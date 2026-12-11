// I12: acceptance via API pubbliche con Postgres e worker reali e provider controllato.
// API in prova:
// - `GET /api/projects/:id/tester/operations` (vista tester del titolare, abilitata e accesa) →
//   { latencies: { phase, median, p95, sampleSize }[]  con phase fra 'tutor_first_token', 'tutor_turn_end', 'evaluation_wait',
//       'roadmap_generation', 'pool_generation', 'queue_wait';
//     providerRejections: { rateLimited: number, quota: number };
//     jobs: { workId, type, priority, slot: 'interactive' | 'background', attempt, startedAt, finishedAt, outcome, interruptionReason }[];
//     administrations: { exerciseId, cycles: { cycleId, invocations: { providerAttemptId, status, unavailability }[] }[] }[];
//     turns: { turnId, corrections: { reason, modelConfigId }[], continuitySummaryMissing: boolean }[];
//     artifactChecks: { artifactId, type, dataBytes, stateCount, phaseMs: Record<string, number>, totalMs, outcome, discardRule }[];
//     artifactGenerations: { artifactId, attempts, tokens, generatorMs, fallback }[];
//     technicalProblems: { kind: 'silence_cap' | 'roadmap_restart' | 'roadmap_error' | 'import_over_limit', occurredAt }[] };
// - un 429 con `error.code = 'insufficient_quota'` è un rifiuto di quota «non eseguito» (`rejected`, `quota_exhausted`);
//   un 429 con `retry-after` è un rifiuto di frequenza; una connessione chiusa dopo l'invio è un'invocazione `uncertain`;
// - `limits.repositoryMaxFiles` (config/limits.json) è il limite che rende un'importazione «oltre limite».
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type TutorStep = { kind: 'rate_limit' } | { kind: 'silent' } | ({ kind: 'call' } & ScriptedCall);
type ReviewerStep = 'quota' | 'server_error' | 'uncertain' | 'verdict';
type Latency = { phase: string; median: number | null; p95: number | null; sampleSize: number };
type Operations = {
  latencies: Latency[];
  providerRejections: { rateLimited: number; quota: number };
  jobs: { workId: string; type: string; priority: number; slot: string; attempt: number; startedAt: string; finishedAt: string | null; outcome: string; interruptionReason: string | null }[];
  administrations: { exerciseId: string; cycles: { cycleId: string; invocations: { providerAttemptId: string; status: string; unavailability: string | null }[] }[] }[];
  turns: { turnId: string; corrections: { reason: string; modelConfigId: string }[]; continuitySummaryMissing: boolean }[];
  artifactChecks: { artifactId: string; type: string; dataBytes: number; stateCount: number; phaseMs: Record<string, number>; totalMs: number; outcome: string; discardRule: string | null }[];
  artifactGenerations: { artifactId: string; attempts: number; tokens: number; generatorMs: number; fallback: boolean }[];
  technicalProblems: { kind: string; occurredAt: string }[];
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const LEARNER_ANSWER = 'Risposta privata del learner i12: la chiave del cliente è una sola.';
const LEARNER_MESSAGE = 'Messaggio privato del learner i12';
const TUTOR_TEXT = 'Spiegazione privata del Tutor i12';
const REFERENCE_ANSWER = 'Soluzione privata i12: la chiave del cliente.';
const REPOSITORY_CODE = 'const segretoDelRepositoryI12 = 42;';
const DIAGRAM_SUMMARY = 'Il primario invia le scritture alla replica i12.';
const NOT_OBSERVATIONAL = /threshold|soglia|alarm|allarm|alert|penalt|sla"|budget/i;
const PHASES = ['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait'];
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let fixtureDirectory = '';
let tutorModelConfigId = '';
let roadmapFailures = 0;
const tutorSteps: TutorStep[] = [];
// The turns that answer LEARNER_MESSAGE take their steps from here: a background turn (the return after an evaluation cycle) never sees the message.
const messageSteps: TutorStep[] = [];
const reviewerSteps: ReviewerStep[] = [];
const artifactOutputs: object[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i12', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: 'Perché un ordine ha un solo cliente?', referenceAnswer: REFERENCE_ANSWER,
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      // An unscripted turn asks: the Tutor may explain at most three times in a row (ORDINARY_EXPLAIN_LIMIT), and the returns after each evaluation cycle are unscripted turns.
      const step = (body.includes(LEARNER_MESSAGE) ? messageSteps.shift() : undefined) ?? tutorSteps.shift()
        ?? { kind: 'call', name: 'ask', args: { conceptId: 'joins', intent: 'Ragionare', presentation: { message: TUTOR_TEXT }, response: { kind: 'free_text' } } };
      if (step.kind === 'rate_limit') {
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '1' }).end(JSON.stringify({ error: { message: 'Rate limit reached' } }));
      } else if (step.kind === 'silent') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.flushHeaders();
      } else {
        streamCall(response, input.model, step.name, step.args);
      }
    } else if (input.model === 'reviewer') {
      const step = reviewerSteps.shift() ?? 'verdict';
      if (step === 'quota') response.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
      else if (step === 'server_error') response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'provider failed' } }));
      else if (step === 'uncertain') request.socket.destroy();
      else streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      if (roadmapFailures > 0) {
        roadmapFailures -= 1;
        response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'roadmap failed' } }));
        return;
      }
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: openItem((JSON.parse(text) as { itemId: string }).itemId) });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'La chiave del cliente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'artifact' && tool === 'submit_artifact') {
      const output = artifactOutputs.shift();
      if (!output) response.writeHead(500).end();
      else streamCall(response, input.model, tool, output);
    } else {
      // The continuity summary is never produced: the node change completes without it.
      response.writeHead(500).end();
    }
  });
});

const operationsUrl = (projectId: string) => `${environment.baseUrl}/api/projects/${projectId}/tester/operations`;
async function operations(projectId: string): Promise<Operations> {
  const response = await authenticatedFetch(operationsUrl(projectId));
  expect(response.status).toBe(200);
  return await response.json() as Operations;
}

async function readyProject(topic: string): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  return projectId;
}

async function approvedProject(topic: string): Promise<string> {
  const projectId = await readyProject(topic);
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  return projectId;
}

async function tutorEntries(projectId: string): Promise<number> {
  return (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0;
}

async function allEvents(projectId: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('I12 acceptance: diagnostica operativa osservativa di lavori, invocazioni e turni', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-i12-'));
    // A local folder with two files: over the import limit of one file set below.
    const folder = join(fixtureDirectory, 'local', 'utente_i12', 'grande');
    mkdirSync(folder, { recursive: true });
    for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
    writeFileSync(join(folder, 'a.ts'), `${REPOSITORY_CODE}\n`);
    writeFileSync(join(folder, 'b.ts'), `${REPOSITORY_CODE}\n`);
    execFileSync('git', ['add', '.'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: folder, stdio: 'ignore' });
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');

    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, limits: { modelSilenceMs: 1_500, repositoryMaxFiles: 1 } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i12@example.test', username: 'utente_i12', password: 'a-long-i12-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
      ['tutor', 'tutor'], ['continuity_summary', 'summary'], ['artifact_generator', 'artifact']] as const) {
      const receipt = await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
      if (role === 'tutor') tutorModelConfigId = receipt.modelConfigId;
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'i12@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('distingue attese, lavori, cicli e invocazioni rejected/failed/uncertain, correzioni e riassunti mancanti, senza soglie né testi nei log', async () => {
    roadmapFailures = 1;
    const projectId = await approvedProject('Diagnostica operativa');
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    // The exercise is an open L2 answer: the L1 pass is seeded, so the Tutor's exercise on t1 is at level 2.
    const seeded = await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });

    // A frequency refusal, then the exercise.
    tutorSteps.push({ kind: 'rate_limit' }, { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const administered = async () => (await client.getProject(projectId)).exercises?.find((entry) => entry.exerciseId !== seeded)?.exerciseId;
    await expect.poll(administered, { timeout: 60_000 }).toBeTruthy();
    const exerciseId = (await administered())!;

    // Quota not executed, failure, uncertain invocation, then a verdict: each «Riprova» is a new cycle of the same administration.
    // A failed or uncertain invocation of the Reviewer is repeated once in its cycle (decision ticket 20): those cycles get two of them.
    reviewerSteps.push('quota', 'server_error', 'server_error', 'uncertain', 'uncertain');
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: LEARNER_ANSWER } } });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    for (let retry = 0; retry < 3; retry += 1) {
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('error');
      await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    }
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    // The Tutor's turn on the outcome must be over before the learner writes.
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');

    // A turn corrected once (missing conceptId), then a node change whose continuity summary is missing.
    const before = await tutorEntries(projectId);
    messageSteps.push(
      { kind: 'call', name: 'explain', args: { intent: 'Spiegare', presentation: { message: TUTOR_TEXT } } },
      { kind: 'call', name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: TUTOR_TEXT } } },
    );
    const corrected = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: LEARNER_MESSAGE });
    await expect.poll(() => tutorEntries(projectId), { timeout: 120_000 }).toBeGreaterThan(before);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');
    expect(messageSteps).toEqual([]);
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: 1 });
    // The node change itself: the session left owes its continuity summary, which the summary model never produces.
    const focus = (await client.getProject(projectId)).focus;
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'subquery' });

    await expect.poll(async () => (await operations(projectId)).turns.some((turn) => turn.continuitySummaryMissing), { timeout: 60_000 }).toBe(true);
    const view = await operations(projectId);

    // Waits: first token and turn end, evaluation, roadmap and pool, queue; median, p95 and sample size are observations.
    expect(view.latencies.map(({ phase }) => phase)).toEqual(expect.arrayContaining(PHASES));
    for (const phase of PHASES) {
      expect(view.latencies.find((entry) => entry.phase === phase)).toMatchObject({ median: expect.any(Number), p95: expect.any(Number), sampleSize: expect.any(Number) });
      expect(view.latencies.find((entry) => entry.phase === phase)!.sampleSize).toBeGreaterThan(0);
    }
    expect(view.providerRejections.rateLimited).toBeGreaterThanOrEqual(1);
    expect(view.providerRejections.quota).toBe(1);

    // Jobs: start, end, outcome, type, priority, slot, attempt and interruption reason.
    expect(view.jobs.map(({ type }) => type)).toEqual(expect.arrayContaining(['roadmap_generation', 'exercise_preparation', 'tutor_turn', 'exercise_evaluation']));
    for (const job of view.jobs) {
      expect(job).toMatchObject({ workId: expect.any(String), priority: expect.any(Number), slot: expect.stringMatching(/^(interactive|background)$/), attempt: expect.any(Number), startedAt: expect.any(String), outcome: expect.any(String) });
      expect(job).toHaveProperty('finishedAt');
      expect(job).toHaveProperty('interruptionReason');
    }
    expect(view.jobs.filter((job) => job.type === 'exercise_evaluation' && job.interruptionReason !== null).length).toBeGreaterThanOrEqual(3);
    expect(view.jobs.find((job) => job.type === 'roadmap_generation' && job.attempt > 1)).toBeDefined();

    // Cycles and invocations of the administration: quota not executed, failure and uncertainty stay distinct.
    const administration = view.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    expect(administration.cycles.map((cycle) => cycle.invocations.at(-1)!.status)).toEqual(['rejected', 'failed', 'uncertain', 'received']);
    expect(administration.cycles[0]!.invocations.at(-1)!.unavailability).toBe('quota_exhausted');
    expect(new Set(administration.cycles.map(({ cycleId }) => cycleId)).size).toBe(4);

    // The turn: correction with its reason and the model configuration; the missing continuity summary.
    expect(view.turns.find((turn) => turn.turnId === corrected.refs.turnId)).toMatchObject({ corrections: [{ reason: expect.any(String), modelConfigId: tutorModelConfigId }] });
    expect(view.turns.filter((turn) => turn.continuitySummaryMissing)).toHaveLength(1);

    // The technical failures produced exactly one evaluation, the final one: none of them is a grade.
    expect((await allEvents(projectId)).filter((event) => event.type === 'exercise_evaluation_completed')).toHaveLength(1);
    expect((await client.getExercise(projectId, exerciseId)) as unknown).toMatchObject({ evidence: { outcome: 'pass' } });

    // Observational only, and no answer texts in the view or in the structured technical logs.
    expect(JSON.stringify(view)).not.toMatch(NOT_OBSERVATIONAL);
    const structured = environment.logs.split('\n').filter((line) => line.startsWith('{'));
    expect(structured.some((line) => line.includes(exerciseId))).toBe(true);
    for (const absent of [LEARNER_ANSWER, LEARNER_MESSAGE, TUTOR_TEXT, REFERENCE_ANSWER]) {
      expect(JSON.stringify(view)).not.toContain(absent);
      expect(environment.logs).not.toContain(absent);
    }

    // Only the owner reads it.
    const other = await client.createAccount({ email: 'i12-other@example.test', password: 'a-long-i12-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-i12-other-password' }) });
    expect([403, 404]).toContain((await fetch(operationsUrl(projectId), { headers: { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' } })).status);
  }, 900_000);

  it('mostra controlli e generazione degli artefatti e tiene silenzi, roadmap fallite e importazioni oltre limite come problemi tecnici, non come fail', async () => {
    const projectId = await approvedProject('Artefatti e problemi tecnici');
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;

    // The first diagram breaks a rule (a `click` line), the second is accepted.
    artifactOutputs.push(
      { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]\n  click primario "https://example.test"', semanticSummary: DIAGRAM_SUMMARY },
      { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: DIAGRAM_SUMMARY },
    );
    tutorSteps.push({ kind: 'call', name: 'explain', args: { conceptId: 'joins', intent: 'Mostrare il flusso', presentation: { message: TUTOR_TEXT, artifacts: [{ type: 'diagram', goal: 'Mostra il flusso fra primario e replica' }] } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 90_000 }).toContain(DIAGRAM_SUMMARY);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');

    // A silent provider: the configured silence ceiling ends the turn (twice, with the single automatic repetition).
    messageSteps.push({ kind: 'silent' }, { kind: 'silent' });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: LEARNER_MESSAGE });
    await expect.poll(async () => (await operations(projectId)).technicalProblems.map(({ kind }) => kind), { timeout: 120_000 }).toContain('silence_cap');

    const view = await operations(projectId);
    const checks = view.artifactChecks.filter((check) => check.type === 'diagram');
    expect(checks.map(({ outcome }) => outcome)).toEqual(['discarded', 'accepted']);
    expect(checks[0]!.discardRule).toBe('click');
    expect(checks[1]!.discardRule).toBeNull();
    for (const check of checks) {
      expect(check).toMatchObject({ dataBytes: expect.any(Number), stateCount: expect.any(Number), totalMs: expect.any(Number) });
      expect(Object.keys(check.phaseMs).length).toBeGreaterThan(0);
      expect(Object.values(check.phaseMs).every((value) => typeof value === 'number')).toBe(true);
    }
    expect(view.artifactGenerations.find((generation) => generation.artifactId === checks[1]!.artifactId)).toMatchObject({
      attempts: 2, tokens: expect.any(Number), generatorMs: expect.any(Number), fallback: false,
    });

    // Roadmap restarts and error: a technical problem of another project.
    // Both cycles of the generation (an initial invocation and three corrections each, then one restart) fail.
    roadmapFailures = 8;
    const failedRoadmapProject = await readyProject('Roadmap guasta');
    await client.confirmPerformances(failedRoadmapProject, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(failedRoadmapProject, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await operations(failedRoadmapProject)).technicalProblems.map(({ kind }) => kind), { timeout: 90_000 })
      .toEqual(expect.arrayContaining(['roadmap_restart', 'roadmap_error']));

    // An import over the file limit.
    const importProject = await readyProject('Importazione oltre limite');
    await client.importRepository(importProject, { commandId: newCommandId(), url: 'local:grande' });
    await expect.poll(async () => (await operations(importProject)).technicalProblems.map(({ kind }) => kind), { timeout: 60_000 }).toContain('import_over_limit');

    // None of them became a grade, and no repository code reached the technical logs.
    for (const id of [projectId, failedRoadmapProject, importProject]) {
      expect((await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_completed')).toEqual([]);
      expect(JSON.stringify((await operations(id)).technicalProblems)).not.toContain('"fail"');
      expect(JSON.stringify(await operations(id))).not.toMatch(NOT_OBSERVATIONAL);
    }
    expect(environment.logs).not.toContain(REPOSITORY_CODE);
    expect(environment.logs).not.toContain(TUTOR_TEXT);
  }, 900_000);
});

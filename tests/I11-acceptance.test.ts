// I11: acceptance via API pubbliche con Postgres e worker reali, provider controllato e orologio iniettato.
// API in prova:
// - `GET /api/account/dashboard[?projectId=<id>]` (sessione del titolare; un progetto altrui → 403/404) →
//   { experience: { perceivedDifficulty: { easy, effortful, very_hard, sampleSize }, interruptions, continueRequests,
//                   feedback: { rephrase, reports } },
//     reviewer: { outcomes: { pass, partial, fail }, contested, reviewerErrors, technicalFailures },
//     reliability: { unresolvedErrors: { projectId, exerciseId, kind: 'reviewer_error' | 'technical' }[],
//                    suspendedContents: { projectId, itemId, reason }[],
//                    artifacts: { artifactId, validity }[], codeReferences: { reference, validity }[] },
//     performance: { latencies: { phase, median, p95, sampleSize }[], costs: { callsWithoutKnownCost, knownTotalUsd } } };
//   la fase 'evaluation_wait' (nome delle fasi di I12) misura dall'ultimo fra risposta e chiusura dell'autovalutazione alla valutazione;
// - «chiedere di proseguire» = `next_node`; «interruzione» = `stop_turn`; «feedback» = scelte «Riformula» e segnalazioni;
// - la vista dell'esercizio espone `answeredAt`; l'istante della valutazione è `occurredAt` del fatto `exercise_evaluation_completed`
//   (istanti dell'orologio iniettato).
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type TutorStep = { kind: 'hold' } | ({ kind: 'call' } & ScriptedCall);
type ReviewerMode = 'pass' | 'fail' | 'wrong_tool' | 'server_error';
type Latency = { phase: string; median: number | null; p95: number | null; sampleSize: number };
type Dashboard = {
  experience: { perceivedDifficulty: { easy: number; effortful: number; very_hard: number; sampleSize: number }; interruptions: number; continueRequests: number; feedback: { rephrase: number; reports: number } };
  reviewer: { outcomes: { pass: number; partial: number; fail: number }; contested: number; reviewerErrors: number; technicalFailures: number };
  reliability: {
    unresolvedErrors: { projectId: string; exerciseId: string; kind: string }[];
    suspendedContents: { projectId: string; itemId: string; reason: string }[];
    artifacts: { artifactId: string; validity: string }[];
    codeReferences: { reference: string; validity: string }[];
  };
  performance: { latencies: Latency[]; costs: { callsWithoutKnownCost: number; knownTotalUsd: number | null } };
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const MINUTE = 60_000;
const VOLUNTARY_MS = 10 * MINUTE;
const EMAIL = 'i11@example.test';
const PASSWORD = 'a-long-i11-password';
const DIAGRAM_SUMMARY = 'Il primario invia le scritture alla replica i11.';
const CONTEST_REASON = 'Ho risposto bene ma il voto non lo dice';
// Elo, predictions and reserved traces never travel in ordinary responses, SSE or the dashboard.
const RESERVED = /"(rating\w*|elo\w*|prediction\w*|predictedProbability|rawOutput|providerPrompt|systemPrompt|trace\w*)"\s*:/i;
// The dashboard also never carries the Tutor's tool arguments (`goal` of a requested artifact, reserved trace of the turn): it shows the summary the learner sees.
// The project and exercise snapshots keep their own `goal` (the learner's answers, the artifact request of the exercise view), so this applies to the dashboard.
const RESERVED_IN_DASHBOARD = new RegExp(RESERVED.source.replace('"(', '"(goal|'), 'i');
const NOT_A_PENALTY = /penalt|malus|score/i;
const performanceId = crypto.randomUUID();

let current = Date.parse('2026-03-02T09:00:00.000Z');
let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let reviewerMode: ReviewerMode = 'pass';
let generatorBroken = false;
const tutorSteps: TutorStep[] = [];
// Steps of the turns that answer a given learner message (the key, unique per message): a background turn never sees that message.
const messageSteps = new Map<string, TutorStep>();
let messageCount = 0;
const held: ServerResponse[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i11', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: 'La chiave del cliente.',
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
      const key = [...messageSteps.keys()].find((message) => body.includes(message));
      const keyed = key === undefined ? undefined : messageSteps.get(key);
      if (key !== undefined) messageSteps.delete(key);
      const step = keyed ?? tutorSteps.shift() ?? { kind: 'call', name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
      if (step.kind === 'hold') {
        // The turn stays open until the learner stops it.
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.flushHeaders();
        held.push(response);
      } else {
        streamCall(response, input.model, step.name, step.args);
      }
    } else if (input.model === 'reviewer') {
      if (reviewerMode === 'server_error') response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'provider failed' } }));
      else if (reviewerMode === 'wrong_tool') streamCall(response, input.model, 'explain', { conceptId: 'joins' });
      else streamCall(response, input.model, tool, reviewerMode === 'pass'
        ? { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] }
        : { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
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
      if (generatorBroken) response.writeHead(500).end();
      else streamCall(response, input.model, tool, { item: openItem((JSON.parse(text) as { itemId: string }).itemId) });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'La chiave del cliente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (tool === 'submit_artifact') {
      streamCall(response, input.model, tool, { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: DIAGRAM_SUMMARY });
    } else if (input.model === 'summary') {
      streamCall(response, input.model, tool, { summary: 'Stavamo studiando le join.' });
    } else {
      response.writeHead(500).end();
    }
  });
});

const exerciseCall: TutorStep = { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } };

async function dashboard(query = '', fetcher: typeof fetch = authenticatedFetch): Promise<Dashboard> {
  const response = await fetcher(`${environment.baseUrl}/api/account/dashboard${query}`);
  expect(response.status).toBe(200);
  return await response.json() as Dashboard;
}

async function approvedSession(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 90_000 }).toBe(true);
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
  // The exercises are open L2 answers: the L1 pass is seeded (closed as «easy», without a Reviewer), so the Tutor's exercise on t1 is at level 2.
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1', at: environment.clock.now() });
  return { projectId, sessionId };
}

/** Asks the Tutor for one more exercise and returns its id once it is shown. */
async function newExercise(projectId: string, sessionId: string, first = false): Promise<string> {
  const known = ((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
  if (first) {
    tutorSteps.push(exerciseCall);
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  } else {
    const text = `Un’altra prova (${messageCount += 1}).`;
    messageSteps.set(text, exerciseCall);
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  }
  const fresh = async () => ((await client.getProject(projectId)).exercises ?? []).find(({ exerciseId }) => !known.includes(exerciseId))?.exerciseId;
  await expect.poll(fresh, { timeout: 60_000 }).toBeTruthy();
  return (await fresh())!;
}

/** Waits until the Tutor's turn on the outcome (or on the failure) of an evaluation is over. */
async function tutorIdle(projectId: string): Promise<void> {
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 120_000 }).toBe('idle');
}

async function answer(projectId: string, exerciseId: string, choice: 'easy' | 'effortful' | 'very_hard', expected: 'evaluated' | 'error'): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente.' } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe(expected);
  await tutorIdle(projectId);
}

/** The replay of the project stream, read until the last persisted fact (at most 30 s). */
async function sseText(projectId: string): Promise<string> {
  const last = Math.max(...(await client.getProjectEventHistory(projectId, undefined, 100)).events.map(({ seq }) => seq));
  const controller = new AbortController();
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=0&protocol=1`, { signal: controller.signal });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const stop = setTimeout(() => controller.abort(), 30_000);
  try {
    while (!text.includes(`id: ${last}\n`)) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    // The ceiling aborted the request: the assertions on the text say what is missing.
  } finally {
    clearTimeout(stop);
    controller.abort();
  }
  return text;
}

const measuresOf = async (projectId: string) =>
  JSON.stringify(((await (await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/progress-reading`)).json()) as { measures: unknown }).measures);

describe('I11 acceptance: Esperienza, Affidabilità e attese nella dashboard personale, senza Elo né penalità', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(current) } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
      ['tutor', 'tutor'], ['continuity_summary', 'summary'], ['artifact_generator', 'artifact']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    for (const response of held) response.destroy();
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('separa voto, contestazione, errore del Reviewer e guasto senza voto; Esperienza descrittiva; Affidabilità del solo titolare; nessun Elo', async () => {
    const { projectId, sessionId } = await approvedSession('Dashboard personale');

    reviewerMode = 'pass';
    const passed = await newExercise(projectId, sessionId, true);
    await answer(projectId, passed, 'easy', 'evaluated');
    reviewerMode = 'fail';
    const failed = await newExercise(projectId, sessionId);
    await answer(projectId, failed, 'very_hard', 'evaluated');
    reviewerMode = 'wrong_tool';
    const reviewerError = await newExercise(projectId, sessionId);
    await answer(projectId, reviewerError, 'effortful', 'error');
    reviewerMode = 'server_error';
    const technical = await newExercise(projectId, sessionId);
    await answer(projectId, technical, 'effortful', 'error');
    reviewerMode = 'pass';

    // A validated diagram, then «Riformula».
    const flowMessage = 'Mostrami il flusso.';
    messageSteps.set(flowMessage, { kind: 'call', name: 'explain', args: { conceptId: 'joins', intent: 'Mostrare il flusso', presentation: { message: 'Ecco il flusso.', artifacts: [{ type: 'diagram', goal: 'Mostra il flusso fra primario e replica' }] } } });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: flowMessage });
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 90_000 }).toContain(DIAGRAM_SUMMARY);
    await tutorIdle(projectId);
    const tutorEntry = (await client.getProject(projectId)).conversation!.entries.findLast((entry) => entry.author === 'tutor')!;
    await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: tutorEntry.entryId, choice: 'shorter' });
    await tutorIdle(projectId);

    // Contest the pass; its replacement cannot be generated, so the content stays suspended.
    generatorBroken = true;
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: passed, reason: CONTEST_REASON });
    const contestedItem = (await client.getExercise(projectId, passed)).item!.itemId;

    // Interrupting and asking to proceed are signals, never penalties.
    const measuresBefore = await measuresOf(projectId);
    await tutorIdle(projectId);
    const holdMessage = 'Raccontami di più.';
    messageSteps.set(holdMessage, { kind: 'hold' });
    const heldTurn = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: holdMessage });
    await expect.poll(() => held.length, { timeout: 60_000 }).toBe(1);
    const stopped = await client.stopTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, turnId: heldTurn.refs.turnId! });
    for (const response of held.splice(0)) response.destroy();
    expect(stopped.result).toBe('risposta interrotta: fermata da te');
    const activation = (await client.getProject(projectId)).focus.activationVersion;
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: activation });
    expect(await measuresOf(projectId)).toBe(measuresBefore);

    await expect.poll(async () => (await dashboard()).reliability.suspendedContents.map(({ itemId }) => itemId), { timeout: 120_000 }).toContain(contestedItem);
    const view = await dashboard();

    // Experience: descriptive signals (the seeded L1 pass counts as one more «easy»).
    expect(view.experience.perceivedDifficulty).toMatchObject({ easy: 2, very_hard: 1, effortful: 2, sampleSize: 5 });
    expect(view.experience).toMatchObject({ interruptions: 1, continueRequests: 1, feedback: { rephrase: 1 } });
    expect(JSON.stringify(view.experience)).not.toMatch(NOT_A_PENALTY);

    // Reviewer: a failure without a verdict is never a `fail`.
    expect(view.reviewer).toEqual({ outcomes: { pass: 1, partial: 0, fail: 1 }, contested: 1, reviewerErrors: 1, technicalFailures: 1 });

    // Reliability: unresolved errors, suspended content, validity of artifacts and code references.
    // Each case also names its node in words and by id (review M1), compared exactly.
    expect(view.reliability.unresolvedErrors).toEqual(expect.arrayContaining([
      { projectId, exerciseId: reviewerError, kind: 'reviewer_error', node: expect.any(String), nodeId: expect.any(String) },
      { projectId, exerciseId: technical, kind: 'technical', node: expect.any(String), nodeId: expect.any(String) },
    ]));
    expect(view.reliability.unresolvedErrors.map(({ exerciseId }) => exerciseId)).not.toContain(failed);
    expect(view.reliability.suspendedContents).toContainEqual(expect.objectContaining({ projectId, itemId: contestedItem, reason: expect.any(String) }));
    expect(view.reliability.artifacts).toContainEqual(expect.objectContaining({ validity: 'valid', summary: DIAGRAM_SUMMARY }));
    expect(view.reliability.codeReferences).toEqual([]);
    expect(view.performance.costs.callsWithoutKnownCost).toBeGreaterThan(0);

    // Only the owner's cases: another learner sees none of them and cannot ask for this project.
    const other = await client.createAccount({ email: 'i11-other@example.test', password: 'a-long-i11-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-i11-other-password' }) });
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const otherFetch: typeof fetch = (input, init = {}) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), cookie: otherCookie } });
    const otherView = JSON.stringify(await dashboard('', otherFetch));
    for (const id of [projectId, passed, failed, reviewerError, technical, contestedItem]) expect(otherView).not.toContain(id);
    expect([403, 404]).toContain((await otherFetch(`${environment.baseUrl}/api/account/dashboard?projectId=${projectId}`)).status);

    // No Elo and no reserved traces in ordinary API, SSE and dashboard snapshot (tester view off).
    const stream = await sseText(projectId);
    expect(stream).toContain('exercise_evaluation_completed');
    for (const surface of [JSON.stringify(view), JSON.stringify(await client.getProject(projectId)), JSON.stringify(await client.getExercise(projectId, failed)), stream]) {
      expect(surface).not.toMatch(RESERVED);
    }
    expect(JSON.stringify(view)).not.toMatch(RESERVED_IN_DASHBOARD);
  }, 900_000);

  it('riporta latenze con mediana, p95, fase e numerosità; il tempo volontario dell’autovalutazione resta fuori dall’attesa di valutazione', async () => {
    const { projectId, sessionId } = await approvedSession('Attese');
    reviewerMode = 'pass';
    generatorBroken = false;
    const exerciseId = await newExercise(projectId, sessionId, true);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente.' } } });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');

    // Ten voluntary minutes on the self-assessment, measured by the injected clock.
    current = environment.clock.now().getTime() + VOLUNTARY_MS;
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: EMAIL, password: PASSWORD });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');

    // The wall span between answer and grade includes the voluntary wait…
    const evaluated = await client.getExercise(projectId, exerciseId) as unknown as { answeredAt: string };
    const graded = (await sseText(projectId)).split('\n').filter((line) => line.startsWith('data: {'))
      .map((line) => JSON.parse(line.slice('data: '.length)) as { type?: string; occurredAt?: string; refs?: { exerciseId?: string } })
      .find((event) => event.type === 'exercise_evaluation_completed' && event.refs?.exerciseId === exerciseId)!;
    expect(Date.parse(graded.occurredAt!) - Date.parse(evaluated.answeredAt)).toBeGreaterThanOrEqual(VOLUNTARY_MS);

    // …the evaluation latency does not.
    const latencies = (await dashboard()).performance.latencies;
    const evaluation = latencies.find((entry) => entry.phase === 'evaluation_wait')!;
    expect(evaluation).toMatchObject({ median: expect.any(Number), p95: expect.any(Number) });
    expect(evaluation.sampleSize).toBeGreaterThanOrEqual(1);
    expect(evaluation.p95!).toBeLessThan(VOLUNTARY_MS);
    expect(evaluation.median!).toBeLessThan(VOLUNTARY_MS);
    for (const entry of latencies) {
      expect(entry).toMatchObject({ phase: expect.any(String), sampleSize: expect.any(Number) });
      expect(entry.sampleSize === 0 || (typeof entry.median === 'number' && typeof entry.p95 === 'number')).toBe(true);
    }
    expect(latencies.map(({ phase }) => phase)).toEqual(expect.arrayContaining(['evaluation_wait', 'tutor_first_token', 'tutor_turn_end']));
  }, 600_000);
});

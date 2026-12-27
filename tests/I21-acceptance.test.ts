// File: tests/I21-acceptance.test.ts
// Reali (integration/mvp): attributo «di prova» alla creazione (`createAccount({ isTest: true })`), PATCH amministrativo che ammette solo
// `active` e `testerViewEnabled`; vista tester abilitata (amministratore) e accesa (titolare); superficie QA di I20 dentro lo studio
// (`qa-panel`, `qa-value-<campo>`, `qa-copy-<campo>`, `qa-copy-status`, `qa-event-log`, `qa-log-entry` con `data-kind`, righe console
// `{ mentat: 'qa', kind }`), apertura dello studio con `roadmap-open-conversation-<id>`, «Non ora» V10 `return-plan-decline`, «Messaggio
// al Tutor», `exercise-open-answer`, `exercise-submit`, `exercise-difficulty-easy`, `exercise-retry`; vista operativa I12
// `getTesterOperations` (`administrations[].cycles[]`, `invocations[].status|unavailability`, `providerRejections.quota`,
// `technicalProblems[].kind = 'silence_cap'`, `turns[].corrections`); conversazione con `unavailability: 'quota_exhausted'` e `message`,
// voce `interrupted: true` («risposta interrotta»); esercizio in fase `error` con `failure`, poi `retryExerciseEvaluation`; eventi SSE
// `conversation_updated`, `exercise_evaluation_failed`, `exercise_evaluation_completed`; `mentat measurements jobs` (JSON) come
// diagnostica d'istanza; `mentat retention apply`; credenziale d'istanza `provider_api_key`.
// API in prova:
// - GET /api/projects/:projectId/tester/trace?sessionId=<id> → { sessionId, expired: boolean, turns: [{ turnId, steps: TraceStep[] }] },
//   TraceStep { kind: 'tool_call' | 'rejected_arguments' | 'code_block' | 'correction' | 'prompt' | 'raw_output', tool?, reason?, text?,
//   credential?: { kind, last4, linkedAt } }, redatta lato server; stessi controlli d'accesso della vista operativa I12;
// - GET /api/projects/:projectId/tester/trace/download?sessionId=<id> → allegato JSON con la sola traccia di quella sessione;
// - POST /api/commands/simulate_provider_outcome { commandId, projectId, role: 'tutor' | 'reviewer', outcome: 'provider_failure' |
//   'timeout' | 'quota_exhausted' } → 202 { status: 'accepted', simulationId, scope: { projectId, role, invocations: 1 } }; 403
//   { error: { code: 'simulation_not_allowed' } } senza attributo, abilitazione, vista accesa o titolarità;
// - snapshot I12: invocazione e problema tecnico simulati portano `simulated: true`; `mentat measurements jobs` aggiunge
//   `simulations: { provider_failure, timeout, quota_exhausted }`;
// - nella superficie QA (vista accesa, account di prova): region «Traccia del turno» `qa-trace` con voci `qa-trace-step` (`data-kind`),
//   «Copia diagnostica» `qa-copy-diagnostics`, «Scarica la traccia della sessione» `qa-download-trace`; region «Simulazioni»
//   `qa-simulations` con pulsanti `qa-simulate-<outcome>` e la granularità in parole `qa-simulation-scope`; voci di registro
//   `data-kind="simulation"`.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import { tabTo } from '../packages/testing/src/browser';

type Account = { email: string; username: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ConsoleRecord = { mentat: 'qa'; kind: string } & Record<string, unknown>;
type TutorStep = { kind: 'silent' } | { kind: 'call'; name: string; args: object };
type TraceStep = { kind: string; tool?: string; reason?: string; text?: string; credential?: { kind: string; last4: string; linkedAt: string } };
type Trace = { sessionId: string; expired: boolean; turns: { turnId: string; steps: TraceStep[] }[] };
type Study = { projectId: string; sessionId: string };

const DAY = 86_400_000;
const START = Date.parse('2026-04-06T09:00:00.000Z');
const SECRET_ANSWER = 'rispostaRiservata_i21';
const SECRET_CRITERION = 'criterioRiservato_i21';
const SECRET_KEY = 'sk-i21-chiave-segretissima-9f3c';
const LEARNER_ANSWER = 'Ogni ordine ha una sola chiave del cliente i21';
const REPOSITORY_CODE = 'const codiceRiservato_i21 = 1;';
const SECOND_SESSION_MARKER = 'secondaSessione_i21';
const performanceId = crypto.randomUUID();

let nowMs = START;
let environment: TestEnvironment;
let providerUrl = '';
let collectorOrigin = '';
let fixtureDirectory = '';
let browser: Browser;
const tutorSteps: TutorStep[] = [];
const providerCalls: { model: string; authorization: string | undefined; body: string }[] = [];
const collected: string[] = [];
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
const account = (name: string): Account => ({ email: `i21-${name}@example.test`, username: `i21${name}`, password: `a-long-i21-${name}-password`, cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin = account('admin');
/** The QA agent's second account, created by the administrator as a test account. */
const ada = account('ada');
/** A real account of the owner, tester view enabled and on: the observer. */
const bruno = account('bruno');
/** Bruno's real study, shared by the tests: they only read it or talk to it with ordinary turns. */
let sharedBrunoStudy: Study | undefined;

function connect(target: Account): void {
  target.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (target.cookie) headers.set('cookie', target.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i21', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const ask = (message: string): TutorStep => ({ kind: 'call', name: 'ask', args: { conceptId: 'joins', intent: 'Ragionare', presentation: { message }, response: { kind: 'free_text' } } });
const explain = (message: string): TutorStep => ({ kind: 'call', name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message } } });

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
    providerCalls.push({ model: input.model, authorization: request.headers.authorization, body });
    const tool = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    if (input.model === 'tutor') {
      const step = tutorSteps.shift() ?? ask('Come procedi?');
      if (step.kind === 'silent') { response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' }); response.flushHeaders(); }
      else streamCall(response, input.model, step.name, step.args);
    } else if (input.model === 'reviewer') {
      streamCall(response, input.model, tool, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      streamCall(response, input.model, tool, { item: {
        itemId: (JSON.parse(text) as { itemId: string }).itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'open_short', prompt: 'Perché un ordine ha un solo cliente?', referenceAnswer: SECRET_ANSWER,
        evaluation: { criteria: [{ id: 'c1', text: `Parla della chiave ${SECRET_CRITERION}`, measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
        estimatedDurationSeconds: 60, version: 1, status: 'draft',
      } });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'La chiave del cliente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

const collector = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => { collected.push(`${request.url} ${body}`); response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function login(target: Account): Promise<void> {
  target.cookie = '';
  connect(target);
  await target.client.login({ identifier: target.username, password: target.password });
}

async function travelTo(instant: number): Promise<void> {
  nowMs = instant;
  await environment.restart();
  for (const target of [admin, ada, bruno]) await login(target);
}

/**
 * An approved project (with an imported local repository when asked) and an admitted open item, the study session active. A level-1
 * pass is already recorded a minute earlier, so the code asks the Tutor's exercise at level 2: the open item.
 */
async function studyProject(owner: Account, topic: string, withRepository: boolean): Promise<Study> {
  const { client } = owner;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  if (withRepository) {
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
  }
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const receipt = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === receipt.workId)?.status, { timeout: 90_000 }).toBe('admitted');
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true })).refs.sessionId!;
  await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1', at: new Date(nowMs - 60_000) });
  return { projectId, sessionId };
}

async function brunoReal(): Promise<Study> {
  if (!sharedBrunoStudy) sharedBrunoStudy = await studyProject(bruno, 'Lavoro reale di Bruno', false);
  return sharedBrunoStudy;
}

/** A learner message answered by the scripted Tutor; waits until the turn is over. */
async function say(owner: Account, { projectId, sessionId }: Study, text: string, ...steps: TutorStep[]): Promise<void> {
  // A background turn (the return after an evaluation) would take the scripted steps: they are queued once the conversation is idle.
  await expect.poll(async () => (await owner.client.getProject(projectId)).conversation?.status ?? 'idle', { timeout: 120_000 }).not.toBe('responding');
  tutorSteps.push(...steps);
  const version = (await owner.client.getProject(projectId)).focus.activationVersion;
  const before = (await owner.client.getProject(projectId)).conversation?.entries.length ?? 0;
  await owner.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => {
    const conversation = (await owner.client.getProject(projectId)).conversation;
    return (conversation?.entries.length ?? 0) > before + 1 || conversation?.unavailability !== undefined || conversation?.status === 'failed' ? conversation?.status : 'waiting';
  }, { timeout: 60_000 }).toMatch(/^(idle|failed)$/);
  tutorSteps.length = 0;
}

const authorized = (owner: Account, path: string, init: RequestInit = {}) => fetch(`${environment.baseUrl}${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie: owner.cookie } });
async function trace(owner: Account, { projectId, sessionId }: Study): Promise<Trace> {
  const response = await authorized(owner, `/api/projects/${projectId}/tester/trace?sessionId=${sessionId}`);
  expect(response.status).toBe(200);
  return await response.json() as Trace;
}
async function download(owner: Account, { projectId, sessionId }: Study): Promise<{ status: number; disposition: string | null; text: string }> {
  const response = await authorized(owner, `/api/projects/${projectId}/tester/trace/download?sessionId=${sessionId}`);
  return { status: response.status, disposition: response.headers.get('content-disposition'), text: await response.text() };
}
function simulate(owner: Account, projectId: string, role: 'tutor' | 'reviewer', outcome: 'provider_failure' | 'timeout' | 'quota_exhausted'): Promise<Response> {
  return authorized(owner, '/api/commands/simulate_provider_outcome', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), projectId, role, outcome }),
  });
}

/** Reads the project's event stream from `after` until `done` or the timeout; returns the event names. */
async function events(owner: Account, projectId: string, after: number, done: (names: string[]) => boolean, timeoutMs = 60_000): Promise<string[]> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const names: string[] = [];
  try {
    const response = await fetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie: owner.cookie }, signal: controller.signal });
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      for (const match of decoder.decode(chunk, { stream: true }).matchAll(/^event:\s*(.+)$/gm)) names.push(match[1]!.trim());
      if (done(names)) break;
    }
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  return names;
}

async function answerExercise(owner: Account, projectId: string, exerciseId: string): Promise<void> {
  await owner.client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: LEARNER_ANSWER } } });
  await expect.poll(async () => (await owner.client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await owner.client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
}

async function openPage(owner: Account): Promise<{ context: BrowserContext; page: Page; records: ConsoleRecord[]; consoleText: string[] }> {
  const context = await browser.newContext({ baseURL: environment.baseUrl!, acceptDownloads: true });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: environment.baseUrl! });
  const [name, ...rest] = owner.cookie.split('=');
  await context.addCookies([{ name: name!, value: rest.join('='), url: environment.baseUrl! }]);
  const page = await context.newPage();
  const records: ConsoleRecord[] = [];
  const consoleText: string[] = [];
  page.on('console', (message) => {
    consoleText.push(message.text());
    try { const parsed = JSON.parse(message.text()) as ConsoleRecord; if (parsed?.mentat === 'qa') records.push(parsed); } catch { /* not structured */ }
  });
  return { context, page, records, consoleText };
}

const value = (page: Page, field: string) => page.getByTestId('qa-panel').getByTestId(`qa-value-${field}`);
const logText = async (page: Page, kind: string) => (await page.getByTestId('qa-event-log').locator(`[data-testid="qa-log-entry"][data-kind="${kind}"]`).allTextContents()).join('\n');
const PANEL_FIELDS = ['screen', 'phase', 'activationVersion', 'roadmapVersion', 'seq', 'asOfSeq', 'projectId', 'sessionId', 'exerciseId', 'evidenceId', 'workId', 'evaluationRunId', 'providerAttemptId', 'commandId'];
/** Secrets that may never reach a QA surface: credentials, endpoint, cookie, password. */
const secrets = (owner: Account) => [SECRET_KEY, providerUrl, owner.password, owner.cookie.split('=')[1]!, 'Bearer '];

describe('I21 acceptance: traccia del turno, copia e download autorizzati, simulazioni solo su account di prova', () => {
  beforeAll(async () => {
    fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-i21-'));
    const folder = join(fixtureDirectory, 'local', ada.username, 'repo');
    mkdirSync(folder, { recursive: true });
    for (const args of [['init', '-b', 'main'], ['config', 'user.email', 'fixture@example.test'], ['config', 'user.name', 'Fixture']]) execFileSync('git', args, { cwd: folder, stdio: 'ignore' });
    writeFileSync(join(folder, 'query.ts'), `${REPOSITORY_CODE}\n`);
    execFileSync('git', ['add', '.'], { cwd: folder, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'fixture'], { cwd: folder, stdio: 'ignore' });
    process.env.MENTAT_REPOSITORY_ROOT = join(fixtureDirectory, 'local');
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
      limits: { modelSilenceMs: 1_500, contentTelemetryIntervalSeconds: 1 } });
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, username: admin.username, password: admin.password, birthYear: 1980 });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: true } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_api_key', '--provider', 'openai-compatible', '--secret-stdin'], `${SECRET_KEY}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    const apiKeyCredentialId = credentials.find(({ kind }) => kind === 'provider_api_key')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', model, endpointCredentialId, parameters: {},
        ...(role === 'tutor' ? { accessMode: 'api_key' as const, apiKeyCredentialId } : { accessMode: 'local' as const, apiKeyCredentialId: null }) });
    }
    for (const [learner, isTest] of [[ada, true], [bruno, false]] as const) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, username: learner.username, password: learner.password, birthYear: 1994, ...(isTest ? { isTest } : {}) })).accountId;
      await login(learner);
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      // Bruno shares Contents: a trace must never become an implicit telemetry export.
      await learner.client.saveTelemetryPreferences({ account: { quality: false, content: !isTest } });
      await admin.client.updateAccount(learner.accountId, { testerViewEnabled: true });
      await learner.client.setTesterView({ active: true });
    }
    browser = await chromium.launch();
  }, 240_000);

  afterAll(async () => {
    await browser?.close();
    await environment?.close();
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    for (const server of [provider, collector]) if (server.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
    if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
  }, 60_000);

  it('la traccia mostra strumenti, rifiuti, blocchi e correzioni, redatta lato server; download della sola sessione; niente soluzioni, risposte o codice', async () => {
    const study = await studyProject(ada, 'Traccia di Ada', true);
    // A read of the repository, then arguments the code refuses (an unknown response kind) and their correction.
    await say(ada, study, 'Leggi il file della query',
      { kind: 'call', name: 'read_file', args: { path: 'query.ts' } },
      { kind: 'call', name: 'ask', args: { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Argomento sbagliato' }, response: { kind: 'voice' } } },
      ask('Che cosa fa questa query?'));
    const note = 'Un ordine senza cliente conserva la riga di sinistra.';
    const { conversation, focus } = await ada.client.getProject(study.projectId);
    const reply = (kind: string): TutorStep => ({ kind: 'call', name: 'explain', args: {
      conceptId: 'joins', intent: 'spiega', presentation: { kind, quote: note, message: 'Il LEFT JOIN conserva anche le righe senza corrispondenza.' },
    } });
    tutorSteps.push(reply(note), reply('solido'));
    const { refs } = await ada.client.sendTutorMessage(study.projectId, {
      commandId: newCommandId(), sessionId: study.sessionId, expectedActivationVersion: focus.activationVersion, text: note,
      teachBack: { afterTurnId: conversation!.turnId!, conceptId: 'joins', strategy: 'spiega' },
    });
    await expect.poll(async () => (await ada.client.getProject(study.projectId)).conversation?.entries.at(-1),
      { timeout: 60_000 }).toMatchObject({ author: 'tutor', teachBack: { entryId: refs.entryId, role: 'spiega' } });
    const pupil = (presentation: Record<string, unknown>): TutorStep => ({ kind: 'call', name: 'explain',
      args: { conceptId: 'joins', intent: 'allievo', presentation } });
    tutorSteps.push({ kind: 'call', name: 'explain', args: {
      conceptId: 'joins', intent: 'spiega', from: 73521,
      presentation: { message: 'Prova', 'Nota privata': 1, codeRefs: [{ path: 'osservazione-privata', from: 75521 }] },
    } }, pupil({ kind: 'regola', result: 74521, unexpected: { from: 84521, path: 'dato-privato' } }), pupil({ kind: 'regola' }));
    const { refs: pupilRefs } = await ada.client.sendTutorMessage(study.projectId, {
      commandId: newCommandId(), sessionId: study.sessionId, expectedActivationVersion: focus.activationVersion, text: 'È lo standard.',
      teachBack: { afterTurnId: refs.turnId!, conceptId: 'joins', strategy: 'allievo' },
    });
    await expect.poll(async () => (await ada.client.getProject(study.projectId)).conversation?.entries.at(-1),
      { timeout: 60_000 }).toMatchObject({ author: 'tutor', teachBack: { entryId: pupilRefs.entryId, role: 'allievo' } });
    // A `next` on a request the learner never made: the code blocks it and the loop corrects it.
    await say(ada, study, 'Spiegami ancora', { kind: 'call', name: 'next', args: { reason: 'learner_request' } }, explain('Ancora una spiegazione'));
    // The Tutor proposes an exercise: its reference answer and criteria are in the internal materials.
    await say(ada, study, 'Proponimi una prova', { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    const exerciseId = (await ada.client.getProject(study.projectId)).exercises!.at(-1)!.exerciseId;

    const before = await trace(ada, study);
    expect(before.sessionId).toBe(study.sessionId);
    expect(before.expired).toBe(false);
    const steps = before.turns.flatMap((turn) => turn.steps);
    const kinds = new Set(steps.map(({ kind }) => kind));
    for (const kind of ['tool_call', 'rejected_arguments', 'code_block', 'correction', 'prompt', 'raw_output']) expect(kinds, kind).toContain(kind);
    expect(steps.find((step) => step.kind === 'tool_call' && step.tool === 'read_file')).toBeDefined();
    expect(steps.find((step) => step.kind === 'rejected_arguments')?.reason).toEqual(expect.any(String));
    expect(steps.find((step) => step.kind === 'code_block')?.reason).toEqual(expect.any(String));
    // The corrections of the trace are those of the I12 operations view.
    const operations = await ada.client.getTesterOperations(study.projectId);
    expect(operations.turns.flatMap((turn) => turn.corrections).length).toBeGreaterThanOrEqual(2);

    // Redacted before reaching the client: credentials at most as kind, last four characters and link date.
    const shipped = JSON.stringify(before);
    for (const secret of secrets(ada)) expect(shipped).not.toContain(secret);
    expect(providerCalls.some(({ model, authorization }) => model === 'tutor' && authorization?.includes(SECRET_KEY))).toBe(true);
    for (const credential of steps.flatMap((step) => (step.credential ? [step.credential] : []))) {
      // IPOTESI: la credenziale nella traccia ha esattamente i campi permessi dalla spec.
      expect(Object.keys(credential).sort()).toEqual(['kind', 'last4', 'linkedAt']);
      expect(credential.last4).toBe('9f3c');
    }
    // No repository code in a technical log, and nothing of the solution before the answer, not even from the internal materials.
    const first = await download(ada, study);
    expect(first.status).toBe(200);
    expect(first.disposition).toMatch(/attachment/);
    for (const surface of [shipped, first.text]) {
      for (const hidden of [REPOSITORY_CODE, SECRET_ANSWER, SECRET_CRITERION, note]) expect(surface).not.toContain(hidden);
      const turn = (JSON.parse(surface) as Trace).turns.find((item) => item.turnId === refs.turnId)!;
      const calls = turn.steps.filter((step) => step.kind === 'tool_call' && step.tool === 'explain');
      expect(calls.map((step) => JSON.parse(step.text!).presentation.kind)).toEqual([
        { redacted: 'learner', length: expect.any(Number) }, 'solido',
      ]);
      const pupilTurn = (JSON.parse(surface) as Trace).turns.find((item) => item.turnId === pupilRefs.turnId)!;
      const attempts = pupilTurn.steps.filter((step) => step.kind === 'tool_call' && step.tool === 'explain');
      expect(attempts.map((step) => JSON.parse(step.text!).presentation.result)).toEqual([
        undefined, { redacted: 'solution', length: 5 }, undefined,
      ]);
      expect(JSON.stringify(pupilTurn)).not.toMatch(/73521|74521|75521|84521|dato-privato|Nota privata|osservazione-privata/);
    }

    // The answer: graded, and never copied into the technical logs.
    await answerExercise(ada, study.projectId, exerciseId);
    await expect.poll(async () => (await ada.client.getExercise(study.projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await say(ada, study, 'Grazie', ask('Vuoi continuare?'));
    const after = JSON.stringify(await trace(ada, study));
    const afterDownload = (await download(ada, study)).text;
    for (const surface of [after, afterDownload]) expect(surface).not.toContain(LEARNER_ANSWER);

    // The download holds only the session it names.
    const version = (await ada.client.getProject(study.projectId)).focus.activationVersion;
    const second: Study = { projectId: study.projectId, sessionId: (await ada.client.activateSession(study.projectId, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'subquery', newChat: true })).refs.sessionId! };
    await say(ada, second, `Nuova sessione ${SECOND_SESSION_MARKER}`, ask(`Domanda ${SECOND_SESSION_MARKER}`));
    const firstAgain = await download(ada, study);
    const parsed = JSON.parse(firstAgain.text) as Trace;
    expect(parsed.sessionId).toBe(study.sessionId);
    expect(firstAgain.text).not.toContain(SECOND_SESSION_MARKER);
    expect(firstAgain.text).not.toContain(second.sessionId);
    // The trace keeps no prose (review of I21): the separation is checked on the second session's turns, not on its text.
    const secondTrace = JSON.parse((await download(ada, second)).text) as Trace;
    expect(secondTrace.sessionId).toBe(second.sessionId);
    expect(secondTrace.turns.length).toBeGreaterThan(0);
    for (const { turnId } of secondTrace.turns) expect(firstAgain.text).not.toContain(turnId);

    // Only the owner, with the view enabled and on; ordinary responses never carry it.
    expect([403, 404]).toContain((await authorized(bruno, `/api/projects/${study.projectId}/tester/trace?sessionId=${study.sessionId}`)).status);
    expect([403, 404]).toContain((await authorized(admin, `/api/projects/${study.projectId}/tester/trace/download?sessionId=${study.sessionId}`)).status);
    await ada.client.setTesterView({ active: false });
    expect((await authorized(ada, `/api/projects/${study.projectId}/tester/trace?sessionId=${study.sessionId}`)).status).toBe(403);
    await ada.client.setTesterView({ active: true });
    // IPOTESI: le chiavi `rawOutput`/`steps` della traccia non compaiono nelle risposte ordinarie.
    expect(JSON.stringify(await ada.client.getProject(study.projectId))).not.toMatch(/raw_output|rawOutput|rejected_arguments/);

    // A trace is not an implicit telemetry export: Bruno (Contents shared) reads and downloads his own, nothing of it leaves.
    const brunoStudy = await brunoReal();
    await say(bruno, brunoStudy, 'Ciao', ask('Da dove partiamo?'));
    await trace(bruno, brunoStudy);
    await download(bruno, brunoStudy);
    // The Contents job sends what was collected in order: once a later message of Bruno has reached the collector, anything the trace
    // reads had collected would have left too.
    await say(bruno, brunoStudy, 'Barriera contenuti i21', ask('Continuiamo?'));
    await expect.poll(() => collected.some((payload) => payload.includes('Barriera contenuti i21')), { timeout: 120_000 }).toBe(true);
    // IPOTESI: nessun campo della traccia (prompt, output grezzo, passi) nei payload inviati al collettore.
    for (const payload of collected) expect(payload).not.toMatch(/raw_output|rawOutput|"steps"|rejected_arguments|code_block/);
  }, 1_200_000);

  it('simulazioni solo su account di prova con vista accesa e titolarità; tre esiti fedeli ai guasti reali; l’account reale resta intatto', async () => {
    const adaStudy = await studyProject(ada, 'Simulazioni di Ada', false);
    const brunoStudy = await brunoReal();
    // The mock's roadmap generation may already carry a restart (I12 `roadmap_restart`): Bruno's problems are compared with these.
    const brunoProblemsBefore = (await bruno.client.getTesterOperations(brunoStudy.projectId)).technicalProblems;

    // A real account: refused by the server even with the public command sent directly.
    const real = await simulate(bruno, brunoStudy.projectId, 'tutor', 'quota_exhausted');
    expect(real.status).toBe(403);
    // IPOTESI: codice d'errore del rifiuto.
    expect(await real.json()).toMatchObject({ error: 'simulation_not_allowed' });
    // The test account needs ownership, enablement and the view on.
    expect([403, 404]).toContain((await simulate(ada, brunoStudy.projectId, 'tutor', 'quota_exhausted')).status);
    await ada.client.setTesterView({ active: false });
    expect((await simulate(ada, adaStudy.projectId, 'tutor', 'quota_exhausted')).status).toBe(403);
    await ada.client.setTesterView({ active: true });
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: false });
    expect((await simulate(ada, adaStudy.projectId, 'tutor', 'quota_exhausted')).status).toBe(403);
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: true });
    await ada.client.setTesterView({ active: true });
    // The attribute is fixed at creation: not changeable afterwards, by anyone.
    const unset = await authorized(admin, `/api/admin/accounts/${bruno.accountId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ isTest: true }) });
    expect(unset.status).toBe(400);
    const reset = await authorized(admin, `/api/admin/accounts/${ada.accountId}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ isTest: false }) });
    expect(reset.status).toBe(400);
    const listed = await admin.client.listAccounts();
    expect(listed.find(({ accountId }) => accountId === ada.accountId)?.isTest).toBe(true);
    expect(listed.find(({ accountId }) => accountId === bruno.accountId)?.isTest).toBe(false);

    // Quota on the Tutor: armed for the next invocation only, its scope stated in the receipt.
    const armed = await simulate(ada, adaStudy.projectId, 'tutor', 'quota_exhausted');
    expect(armed.status).toBe(202);
    // IPOTESI: forma della ricevuta con la granularità esplicita.
    expect(await armed.json()).toMatchObject({ status: 'accepted', simulationId: expect.any(String), scope: { projectId: adaStudy.projectId, role: 'tutor', invocations: 1 } });
    // Meanwhile Bruno's real turn runs unaltered.
    const tutorCallsWith = (sentinel: string) => providerCalls.filter(({ model, body }) => model === 'tutor' && body.includes(sentinel)).length;
    await say(bruno, brunoStudy, 'Una domanda reale', ask('Risposta reale'));
    expect(tutorCallsWith('Una domanda reale')).toBe(1);
    expect((await bruno.client.getProject(brunoStudy.projectId)).conversation?.unavailability).toBeUndefined();
    // Ada's turn: the quota refusal, «not executed», with its dedicated message; the provider is never called.
    expect(tutorCallsWith('Messaggio con quota simulata')).toBe(0);
    const quotaSeq = (await ada.client.getProject(adaStudy.projectId)).asOfSeq;
    const quotaEvents = events(ada, adaStudy.projectId, quotaSeq, (names) => names.includes('conversation_updated'));
    await say(ada, adaStudy, 'Messaggio con quota simulata');
    expect(await quotaEvents).toContain('conversation_updated');
    const quotaConversation = (await ada.client.getProject(adaStudy.projectId)).conversation!;
    expect(quotaConversation.unavailability).toBe('quota_exhausted');
    expect(quotaConversation.message).toEqual(expect.any(String));
    expect(tutorCallsWith('Messaggio con quota simulata')).toBe(0);
    const quotaOperations = await ada.client.getTesterOperations(adaStudy.projectId);
    expect(quotaOperations.providerRejections.quota).toBe(1);
    // I12 lists invocations only under evaluation cycles: the Tutor's quota refusal is read from the rejection count above.
    // IPOTESI: il rifiuto simulato è riconoscibile nella vista operativa (`simulated: true` su turno o problema tecnico).
    expect(JSON.stringify(quotaOperations)).toMatch(/"simulated":true/);
    // The simulation was for one invocation: the next turn is real again (no residual failure).
    await say(ada, adaStudy, 'Di nuovo i21', ask('Ecco la risposta reale'));
    expect(tutorCallsWith('Di nuovo i21')).toBe(1);

    // Timeout on the Tutor: the silence ceiling path, an interrupted reply.
    expect((await simulate(ada, adaStudy.projectId, 'tutor', 'timeout')).status).toBe(202);
    await say(ada, adaStudy, 'Messaggio con timeout simulato');
    await expect.poll(async () => (await ada.client.getTesterOperations(adaStudy.projectId)).technicalProblems.filter(({ kind }) => kind === 'silence_cap').length, { timeout: 60_000 }).toBe(1);
    expect((await ada.client.getProject(adaStudy.projectId)).conversation!.entries.some((entry) => entry.interrupted === true)).toBe(true);

    // Provider failure on the Reviewer: no grade, no evidence; the retry is a real evaluation.
    await say(ada, adaStudy, 'Proponimi una prova', { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    const exerciseId = (await ada.client.getProject(adaStudy.projectId)).exercises!.at(-1)!.exerciseId;
    expect((await simulate(ada, adaStudy.projectId, 'reviewer', 'provider_failure')).status).toBe(202);
    const failureSeq = (await ada.client.getProject(adaStudy.projectId)).asOfSeq;
    const failureEvents = events(ada, adaStudy.projectId, failureSeq, (names) => names.includes('exercise_evaluation_failed'));
    await answerExercise(ada, adaStudy.projectId, exerciseId);
    expect(await failureEvents).toContain('exercise_evaluation_failed');
    const failed = await ada.client.getExercise(adaStudy.projectId, exerciseId);
    expect(failed.phase).toBe('error');
    expect(failed).not.toHaveProperty('evidence');
    expect(JSON.stringify(failed)).not.toMatch(/"outcome"/);
    const retry = await ada.client.retryExerciseEvaluation(adaStudy.projectId, { commandId: newCommandId(), exerciseId });
    expect(retry).toMatchObject({ commandId: expect.any(String) });
    await expect.poll(async () => (await ada.client.getExercise(adaStudy.projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    const cycles = (await ada.client.getTesterOperations(adaStudy.projectId)).administrations.find((entry) => entry.exerciseId === exerciseId)!.cycles;
    expect(cycles.map(({ status }) => status)).toEqual(['error', 'evaluated']);

    // A simulation no invocation takes expires (review of I21: 15 minutes, `providerSimulationMinutes`): the next evaluation is real.
    expect((await simulate(ada, adaStudy.projectId, 'reviewer', 'provider_failure')).status).toBe(202);
    await travelTo(nowMs + 16 * 60_000);
    await say(ada, adaStudy, 'Un’altra prova', { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Un’altra prova.' } } });
    const laterExerciseId = (await ada.client.getProject(adaStudy.projectId)).exercises!.at(-1)!.exerciseId;
    expect(laterExerciseId).not.toBe(exerciseId);
    await answerExercise(ada, adaStudy.projectId, laterExerciseId);
    await expect.poll(async () => (await ada.client.getExercise(adaStudy.projectId, laterExerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');

    // Bruno's real work kept its jobs, invocations and paths: nothing simulated, no refusal, no silence ceiling.
    const brunoOperations = await bruno.client.getTesterOperations(brunoStudy.projectId);
    expect(brunoOperations.providerRejections).toEqual({ rateLimited: 0, quota: 0 });
    expect(brunoOperations.technicalProblems).toEqual(brunoProblemsBefore);
    expect(brunoOperations.technicalProblems.filter(({ kind }) => kind === 'silence_cap')).toEqual([]);
    expect(JSON.stringify(brunoOperations)).not.toMatch(/"simulated":true/);

    // Instance diagnostics: the simulated events are recognizable.
    const measurements = JSON.parse(await environment.runCli(['measurements', 'jobs'])) as { simulations?: Record<string, number> };
    // IPOTESI: conteggio delle simulazioni nella diagnostica d'istanza, separato dai guasti reali.
    expect(measurements.simulations).toEqual({ provider_failure: 1, timeout: 1, quota_exhausted: 1 });
  }, 1_200_000);

  it('flusso Browser dell’agente QA: simulazione con granularità in parole, «Copia diagnostica» dello stato mostrato, download; nulla sul reale; scadenza a 90 giorni', async () => {
    const study = await studyProject(ada, 'Flusso QA di Ada', false);
    await say(ada, study, 'Proponimi una prova', { kind: 'call', name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    const { context, page, consoleText } = await openPage(ada);
    try {
      await page.goto(`/#project-${study.projectId}`);
      await tabTo(page, `roadmap-open-conversation-${study.projectId}`);
      await page.keyboard.press('Enter');
      await expect.poll(() => page.getByTestId('exercise-open-answer').isVisible(), { timeout: 60_000 }).toBe(true);
      if (await page.getByTestId('return-plan-decline').count()) { await tabTo(page, 'return-plan-decline'); await page.keyboard.press('Enter'); }
      await expect.poll(() => page.locator('dialog[open] [data-testid="qa-panel"]').count(), { timeout: 60_000 }).toBe(1);

      // The trace is on the same surface.
      await expect.poll(() => page.locator('dialog[open] [data-testid="qa-trace"] [data-testid="qa-trace-step"]').count(), { timeout: 60_000 }).toBeGreaterThan(0);

      // «Copia diagnostica»: the JSON of the state shown, with identity, versions and sequence. The copy is the state at the click; an
      // event may arrive around it, so the panel is read before and after the click and either reading may be the one copied.
      await expect.poll(async () => (await value(page, 'seq').textContent())!.trim(), { timeout: 60_000 }).toMatch(/^\d+$/);
      const panel = async () => Object.fromEntries(await Promise.all(PANEL_FIELDS.map(async (field) => [field, (await value(page, field).textContent())!.trim()] as const)));
      const shownBefore = await panel();
      await tabTo(page, 'qa-copy-diagnostics');
      await page.keyboard.press('Enter');
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 10_000 }).toMatch(/^\{/);
      const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as { values: Record<string, string> } & Record<string, unknown>;
      const shownAfter = await panel();
      // IPOTESI (corretta per la corsa): le sequenze copiate sono numeriche e non superano quelle mostrate dopo, perché crescono soltanto;
      // fra le due letture del pannello possono arrivare più eventi, quindi il valore copiato può non coincidere con nessuna delle due.
      const sequences = ['seq', 'asOfSeq'];
      for (const field of sequences) expect(Number(copied.values[field]), field).toBeLessThanOrEqual(Number(shownAfter[field]));
      for (const field of PANEL_FIELDS.filter((name) => !sequences.includes(name))) {
        // IPOTESI: il JSON porta i valori del pannello con le stesse parole mostrate («non applicabile», «mancante»).
        expect([shownBefore[field], shownAfter[field]].some((shown) => shown!.includes(String(copied.values[field]))), field).toBe(true);
      }
      expect(copied.values.projectId).toBe(study.projectId);
      expect(copied.values.sessionId).toBe(study.sessionId);
      expect(copied.values.seq).toMatch(/\d+/);

      // The download holds this session's trace only.
      const [file] = await Promise.all([page.waitForEvent('download'), (async () => { await tabTo(page, 'qa-download-trace'); await page.keyboard.press('Enter'); })()]);
      const downloaded = readFileSync((await file.path())!, 'utf8');
      expect((JSON.parse(downloaded) as Trace).sessionId).toBe(study.sessionId);

      // Before the answer, nothing of the solution on any surface; never a secret.
      const surfaces = [await page.content(), consoleText.join('\n'), JSON.stringify(copied), downloaded].join('\n');
      for (const hidden of [SECRET_ANSWER, SECRET_CRITERION, ...secrets(ada)]) expect(surfaces).not.toContain(hidden);

      // Simulation controls: granularity and effect in words, in the interface and in the log.
      const simulations = page.locator('dialog[open] [data-testid="qa-simulations"]');
      // IPOTESI: testo della granularità.
      expect(await simulations.getByTestId('qa-simulation-scope').textContent()).toMatch(/prossima invocazione/i);
      for (const outcome of ['provider_failure', 'timeout', 'quota_exhausted']) expect(await simulations.getByTestId(`qa-simulate-${outcome}`).count()).toBe(1);
      await tabTo(page, 'qa-simulate-quota_exhausted');
      await page.keyboard.press('Enter');
      await expect.poll(() => logText(page, 'simulation'), { timeout: 60_000 }).toMatch(/simulat[\s\S]*prossima invocazione/i);

      // The answer by keyboard; the reviewer… is not armed here: the quota is the Tutor's next invocation, after the evaluation.
      await tabTo(page, 'exercise-open-answer');
      await page.keyboard.type(LEARNER_ANSWER);
      await tabTo(page, 'exercise-submit');
      await page.keyboard.press('Enter');
      await tabTo(page, 'exercise-difficulty-easy');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await ada.client.getExercise(study.projectId, (await ada.client.getProject(study.projectId)).exercises!.at(-1)!.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
      // The Tutor's next invocation after the evaluation is the automatic return turn on the exercise outcome (exercise return rule):
      // the simulated quota refusal lands there, before any new message of the learner.
      await expect.poll(() => logText(page, 'quota'), { timeout: 60_000 }).toMatch(/non eseguita/);
      // IPOTESI: la voce di quota simulata lo dice in parole.
      expect(await logText(page, 'quota')).toMatch(/simulat/i);
      await expect.poll(async () => (await ada.client.getProject(study.projectId)).conversation?.unavailability, { timeout: 60_000 }).toBe('quota_exhausted');
      // The learner's answer never reaches a technical surface.
      expect([consoleText.join('\n'), await logText(page, 'simulation'), await logText(page, 'quota')].join('\n')).not.toContain(LEARNER_ANSWER);
    } finally {
      await context.close();
    }

    // The real account: no simulation controls at all, with the same view on.
    const brunoStudy = await brunoReal();
    const brunoPage = await openPage(bruno);
    try {
      await brunoPage.page.goto(`/#project-${brunoStudy.projectId}`);
      await brunoPage.page.getByTestId(`roadmap-open-conversation-${brunoStudy.projectId}`).click();
      await expect.poll(() => brunoPage.page.getByTestId('qa-panel').count(), { timeout: 60_000 }).toBeGreaterThan(0);
      expect(await brunoPage.page.getByTestId('qa-simulations').count()).toBe(0);
      expect(await brunoPage.page.locator('[data-testid^="qa-simulate-"]').count()).toBe(0);
      // I23: neither the test clock nor the project reset exists in a real account's interface.
      for (const control of ['qa-test-clock', 'qa-advance-clock', 'qa-reset', 'qa-reset-project']) expect(await brunoPage.page.getByTestId(control).count()).toBe(0);
      // The attribute is never editable from the QA surface.
      // IPOTESI: nessun controllo nominato «di prova» nella pagina.
      expect(await brunoPage.page.getByRole('checkbox', { name: /di prova/i }).count()).toBe(0);
    } finally {
      await brunoPage.context.close();
    }

    // Traces and raw output are technical logs: 90 days; the pedagogical facts stay.
    const entriesBefore = (await ada.client.getProject(study.projectId)).conversation!.entries.length;
    await travelTo(START + 89 * DAY);
    await environment.runCli(['retention', 'apply']);
    expect((await trace(ada, study)).turns.length).toBeGreaterThan(0);
    await travelTo(START + 91 * DAY);
    await environment.runCli(['retention', 'apply']);
    const expired = await trace(ada, study);
    expect(expired.expired).toBe(true);
    expect(expired.turns).toEqual([]);
    expect(JSON.stringify(expired)).not.toMatch(/raw_output|"prompt"/);
    expect((await ada.client.getProject(study.projectId)).conversation!.entries.length).toBe(entriesBefore);
  }, 1_200_000);
});

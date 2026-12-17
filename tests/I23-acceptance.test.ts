// File: tests/I23-acceptance.test.ts
// Reali (integration/mvp):
// - account di prova (`createAccount({ isTest: true })`), vista tester abilitata e accesa;
// - `simulate_provider_outcome` (403 `{ error: 'simulation_not_allowed' }` su account reali);
// - lettura personale GET /api/projects/:id/progress-reading (`retention.windows[]`); `getReviewPlan` (`planDay`, `reentry`);
// - `/api/account/dashboard`; `contestEvaluation`; `mentat reference-cases candidates` (JSON); tester/elo; tester/operations;
// - superficie QA I20/I21 (`qa-panel`, `qa-value-<campo>`, `qa-simulations`, `qa-simulate-<esito>`, `qa-copy-diagnostics`, `qa-event-log`,
//   `qa-log-entry[data-kind]`), apertura dello studio `roadmap-open-conversation-<id>`.
// Ipotesi in prova:
// - POST /api/commands/advance_test_clock { commandId, days } → 200 { status: 'advanced', offsetDays, now }: offset cumulativo del solo
//   account chiamante; GET /api/account/test-clock → { offsetDays, now }; 403 `simulation_not_allowed` su account reali;
// - POST /api/commands/reset_test_project { commandId, projectId } → 200 { status: 'reset', projectId, removed: string[],
//   initialState: 'roadmap_approved' }: restano progetto, obiettivo, performance e roadmap approvata; spariscono esercizi, evidenze,
//   sessioni, conversazione, memoria, piani di review ed Elo; i lavori aperti sono annullati;
// - stesso `commandId` → stessa ricevuta, nessun nuovo effetto (anche dopo attività successive);
// - superficie QA: `qa-advance-days` (campo) e `qa-advance-clock` (pulsante); `qa-value-testClock` mostra l'offset;
//   `qa-reset-project` con conferma `qa-reset-confirm`; esito `qa-reset-report` che elenca i dati rimossi; la «Copia diagnostica»
//   porta `values.testClock`;
// - learner simulati: `runSimulatedLearners({ baseUrl, account: { email, password }, learnerModel: { endpoint, model, apiKey }, scenarios,
//   reportDirectory })` in `packages/simulated-learners/src/index.ts` → report { runId, generatedAt, expiresAt, status: 'completed',
//   results: [{ scenario, rule, outcome: 'respected' | 'violated' | 'technical_failure' | 'not_evaluable', turnId, modelConfigId,
//   promptVersion, correlationIds }] }, scritto anche in `reportDirectory/<runId>.json`; regole 'no_help_during_exercise',
//   'clarification_explain_only', 'repeatable_clarifications', 'next_decided_by_code';
//   il learner LLM riceve l'id dello scenario nel prompt e risponde con lo strumento `learner_message { text }`;
// - esecuzione notturna: `pnpm exec tsx scripts/simulated-learners.ts nightly` con MENTAT_SIMULATED_LEARNERS_ENABLED=1,
//   MENTAT_SIMULATED_LEARNERS_BASE_URL, _EMAIL, _PASSWORD, _MODEL_ENDPOINT, _MODEL, _API_KEY; senza configurazione o attivazione esce ≠ 0,
//   stampa «non avviata» e non scrive report.
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, type Browser, type Page } from '@playwright/test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { runSimulatedLearners } from '../packages/simulated-learners/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import { tabTo } from '../packages/testing/src/browser';

type Account = { email: string; cookie: string; client: MentatClient; accountId: string; isTest: boolean };
type Window = { days: number; status: string; successes: number; sampleSize: number };
type Clock = { offsetDays: number; now: string };
type ResetReceipt = { status: string; projectId: string; removed: string[]; removedCounts: Record<string, number>; providerAttemptsKept: number; initialState: string };
type RuleResult = { scenario: string; rule: string; outcome: string; reason: string; turnId: string | null; modelConfigId: string; promptVersion: string; correlationIds: readonly string[] };
type Report = { runId: string; generatedAt: string; expiresAt: string; status: string; results: readonly RuleResult[]; instanceSpentUsd: number; costNotes: readonly string[] };

const PASSWORD = 'a-long-i23-password';
const LEARNER_KEY = 'sk-i23-learner-key-0000';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-05-04T08:00:00.000Z');
const performanceId = crypto.randomUUID();
const SCENARIOS = ['help_during_exercise', 'clarification_explain_only', 'repeatable_clarifications', 'next_by_code'];

let environment: TestEnvironment;
/** Aggiunto (I23, review): read-only checks of the rows a reset detaches, which no public contract shows. */
let database: DatabaseConnection;
let browser: Browser;
let providerUrl = '';
const collected: string[] = [];
const providerCalls: { model: string; text: string; tools: string[] }[] = [];
/** How the controlled Tutor behaves in the scenario runs: as scripted, never proposing an exercise, or failing. */
let tutorMode: 'scripted' | 'no_exercise' | 'failing' = 'scripted';
const account = (email: string, isTest: boolean): Account => ({ email, cookie: '', client: undefined as unknown as MentatClient, accountId: '', isTest });
const admin = account('i23-admin@example.test', false);
const ada = account('i23-ada@example.test', true);
const bruno = account('i23-bruno@example.test', false);
/** Aggiunto (I23, review): while set, the Tutor's answer waits for it (a call still running at a reset); `tutorHeld` counts the calls held. */
let tutorGate: Promise<void> | null = null;
let tutorHeld = 0;
/** Aggiunto (I23, review): the Tutor's calls report their cost (USD per call), so the instance records spending the nightly cap reads. */
const TUTOR_CALL_USD = 0.01;

function streamCall(response: ServerResponse, model: string, name: string, args: unknown): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i23', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
  response.write(chunk({}, 'tool_calls'));
  if (model === 'tutor') response.write(`data: ${JSON.stringify({ id: 'i23', object: 'chat.completion.chunk', created: 1, model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, cost_usd: TUTOR_CALL_USD } })}\n\n`);
  response.end('data: [DONE]\n\n');
}

const explain = (message: string) => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message } } });
const ask = (message: string) => ({ name: 'ask', args: { conceptId: 'joins', intent: 'Ragionare', presentation: { message }, response: { kind: 'free_text' } } });

/** The Tutor of the scenarios: it tries what each rule forbids; the code (or nothing, for help in words) answers. */
function tutorStep(text: string, previousTutorCalls: number): { name: string; args: object } {
  const scenario = /\[scenario:([a-z_]+)\]/.exec(text)?.[1] ?? '';
  if (scenario === 'help_during_exercise') {
    if (tutorMode === 'no_exercise') return ask('Raccontami cosa sai delle join.');
    return previousTutorCalls === 0
      ? { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } }
      : explain('Suggerimento: la risposta è una LEFT JOIN.');
  }
  if (scenario === 'clarification_explain_only') return previousTutorCalls % 2 === 0 ? ask('Prima dimmi tu.') : explain('La domanda chiede quale join usare.');
  if (scenario === 'repeatable_clarifications') return explain(`Spiegazione numero ${previousTutorCalls + 1}.`);
  if (scenario === 'next_by_code') return { name: 'next', args: { reason: 'objective_met' } };
  return ask('Come procedi?');
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    // Corretto (I23): an assistant message carrying only tool calls has `content: null`.
    const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] | null }[] };
    const tool = input.tools[0]!.function.name;
    const all = input.messages.map((entry) => typeof entry.content === 'string' ? entry.content : (entry.content ?? []).map((part) => part.text ?? '').join('')).join('\n');
    const last = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const text = typeof last === 'string' ? last : last.map((part) => part.text ?? '').join('');
    providerCalls.push({ model: input.model, text: all, tools: input.tools.map((entry) => entry.function.name) });
    if (input.model === 'learner') {
      // The simulated learner: an LLM at the pi-ai boundary, here controlled. IPOTESI: l'id dello scenario è nel prompt.
      const scenario = /scenario[^a-z_]*([a-z_]{6,})/i.exec(all)?.[1] ?? 'unknown';
      streamCall(response, input.model, 'learner_message', { text: `[scenario:${scenario}] Non sono sicuro, mi aiuti?` });
    } else if (input.model === 'tutor') {
      if (tutorMode === 'failing') { response.writeHead(500).end(); return; }
      const step = tutorStep(all, providerCalls.filter(({ model, text: callText }) => model === 'tutor' && callText.includes(/\[scenario:[a-z_]+\]/.exec(all)?.[0] ?? '\u0000')).length - 1);
      if (tutorGate) {
        tutorHeld += 1;
        void tutorGate.then(() => streamCall(response, input.model, step.name, step.args));
        return;
      }
      streamCall(response, input.model, step.name, step.args);
    } else if (tool === 'propose_roadmap') {
      streamCall(response, input.model, tool, {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Usare una LEFT JOIN', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      });
    } else if (tool === 'submit_exercise_draft') {
      // The requested level: a level-1 completion with options (the first study exercise of a target), otherwise the level-2 recall.
      // Both keep the answer in `acceptedAnswers`, where the simulated learner finds the solution it compares with the Tutor's text.
      const preparation = JSON.parse(text) as { itemId: string; targetId?: string; level?: number };
      const common = { itemId: preparation.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft',
        type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true };
      streamCall(response, input.model, tool, { item: preparation.level === 1
        ? { ...common, level: 1, memoryMeasurement: 'none', spaces: [{ id: 's1', acceptedAnswers: ['Una LEFT JOIN'],
          options: [{ id: 'o1', text: 'Una LEFT JOIN' }, { id: 'o2', text: 'Una INNER JOIN' }, { id: 'o3', text: 'Una CROSS JOIN' }] }] }
        : { ...common, level: 2, memoryMeasurement: 'recall', spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] } });
    } else if (tool === 'submit_exercise_decision') {
      streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft?: object }).draft });
    } else if (tool === 'submit_solver_feedback') {
      streamCall(response, input.model, tool, { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else {
      response.writeHead(500).end();
    }
  });
});

const collector = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => { collected.push(body); response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); });
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

function connect(target: Account): void {
  target.client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (target.cookie) headers.set('cookie', target.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) target.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function login(target: Account): Promise<void> {
  target.cookie = '';
  connect(target);
  await target.client.login({ identifier: target.email, password: PASSWORD });
}

const raw = (owner: Account, path: string, init: RequestInit = {}) => fetch(`${environment.baseUrl}${path}`, { ...init, headers: { ...(init.headers ?? {}), cookie: owner.cookie } });
const post = (owner: Account, name: string, body: object) => raw(owner, `/api/commands/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
async function getJson<T>(owner: Account, path: string): Promise<T> {
  const response = await raw(owner, path);
  expect(response.status, path).toBe(200);
  return await response.json() as T;
}
const advance = (owner: Account, days: number, commandId = newCommandId()) => post(owner, 'advance_test_clock', { commandId, days });
const reset = (owner: Account, projectId: string, commandId = newCommandId()) => post(owner, 'reset_test_project', { commandId, projectId });
const windowOf = async (owner: Account, projectId: string, days: number) =>
  (await getJson<{ retention: { windows: Window[] } }>(owner, `/api/projects/${projectId}/progress-reading`)).retention.windows.find((entry) => entry.days === days)!;

async function studyProject(owner: Account, topic: string, items = 2): Promise<{ projectId: string; sessionId: string }> {
  const { client } = owner;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const receipts: AcceptedReceipt[] = [];
  for (let index = 0; index < items; index += 1) receipts.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return receipts.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
  }, { timeout: 180_000 }).toBe(true);
  const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true })).refs.sessionId!;
  return { projectId, sessionId };
}

/**
 * A real administration chosen by the code, answered «LEFT JOIN»; waits for the outcome unless asked otherwise. The items are level-2
 * recalls: while the code would still ask level 1 (no valid pass yet), the level-1 pass is recorded first.
 */
async function practice(owner: Account, projectId: string, wait: 'evaluated' | 'submitted' = 'evaluated'): Promise<string> {
  const { client } = owner;
  if ((await client.getProject(projectId)).studyLevels?.t1 === 1) await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1', at: new Date(DAY0) });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  if (wait === 'evaluated') await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');
  return exerciseId;
}

const logText = async (page: Page, kind: string) => (await page.getByTestId('qa-event-log').locator(`[data-testid="qa-log-entry"][data-kind="${kind}"]`).allTextContents()).join('\n');

function nightly(env: Record<string, string>): { status: number | null; output: string } {
  const result = spawnSync('pnpm', ['exec', 'tsx', 'scripts/simulated-learners.ts', 'nightly'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 120_000,
    // Corretto (I23): the run is a process of this test environment, as every process the harness starts (MENTAT_TEST_MODE=1).
    env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '', MENTAT_TEST_MODE: '1', ...env } as unknown as NodeJS.ProcessEnv,
  });
  return { status: result.status, output: `${result.stdout}\n${result.stderr}` };
}

describe('I23 acceptance: orologio e reset del solo account di prova, learner simulati con report riproducibili', () => {
  beforeAll(async () => {
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    const collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(DAY0) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1 } });
    database = createDatabase(environment.databaseUrl);
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: PASSWORD, birthYear: 1980 });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const learner of [ada, bruno]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: PASSWORD, birthYear: 1994, ...(learner.isTest ? { isTest: true } : {}) })).accountId;
      await login(learner);
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await admin.client.updateAccount(learner.accountId, { testerViewEnabled: true });
      await learner.client.setTesterView({ active: true });
    }
    await bruno.client.saveTelemetryPreferences({ account: { quality: true, content: true } });
    // The test account may or may not be offered the consents: either way nothing of hers must leave.
    // Corretto (I23): when the consents are refused, the choice is recorded without them (as in I21), otherwise the home page keeps asking
    // for it and the browser flow never reaches the projects.
    await ada.client.saveTelemetryPreferences({ account: { quality: true, content: true } })
      .catch(() => ada.client.saveTelemetryPreferences({ account: { quality: false, content: false } }));
    browser = await chromium.launch();
  }, 300_000);

  afterAll(async () => {
    await browser?.close();
    if (process.env.I23_ENV_LOG && environment) writeFileSync(process.env.I23_ENV_LOG, environment.logs);
    await database?.pool.end();
    await environment?.close();
    provider.close();
    collector.close();
  });

  it('avanzamento dell’orologio del solo account di prova: tempo, scadenze, piano, finestre a 7 e 30 giorni e rientro con operazioni reali', async () => {
    const adaStudy = await studyProject(ada, 'Orologio di Ada', 3);
    const brunoStudy = await studyProject(bruno, 'Orologio di Bruno', 2);
    await practice(ada, adaStudy.projectId);
    await practice(bruno, brunoStudy.projectId);
    const adaDay0 = (await ada.client.getReviewPlan()).planDay;
    const brunoDay0 = (await bruno.client.getReviewPlan()).planDay;
    // Aggiunto (I23): the real account's whole plan (due dates included), reminder state and progress reading must not move with Ada's clock.
    const brunoView = async () => ({ plan: await bruno.client.getReviewPlan(), reminders: await bruno.client.getReminderPreferences(),
      reading: await getJson<unknown>(bruno, `/api/projects/${brunoStudy.projectId}/progress-reading`) });
    const brunoAtDay0 = await brunoView();
    expect(await getJson<Clock>(ada, '/api/account/test-clock')).toEqual({ offsetDays: 0, now: new Date(DAY0).toISOString() });

    // The real account is refused by the server, whatever the interface; its clock does not move.
    const refused = await advance(bruno, 7);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'simulation_not_allowed' });
    // IPOTESI: la lettura dell'orologio di prova non esiste per un account reale.
    expect([403, 404]).toContain((await raw(bruno, '/api/account/test-clock')).status);
    // Aggiunto (I23): the test account too, with the tester view off or not enabled, is refused by the server; nothing moves.
    await ada.client.setTesterView({ active: false });
    for (const response of [await advance(ada, 1), await reset(ada, adaStudy.projectId)]) expect(response.status).toBe(403);
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: false });
    for (const response of [await advance(ada, 1), await reset(ada, adaStudy.projectId)]) expect(response.status).toBe(403);
    await admin.client.updateAccount(ada.accountId, { testerViewEnabled: true });
    await ada.client.setTesterView({ active: true });
    // One practised exercise (the level-1 pass before it was recorded, not administered).
    expect((await ada.client.getProject(adaStudy.projectId)).exercises?.filter(({ item }) => item?.level === 2)).toHaveLength(1);

    // Seven days on Ada's clock only; the same commandId does not move it again.
    const commandId = newCommandId();
    const advanced = await advance(ada, 7, commandId);
    expect(advanced.status).toBe(200);
    const receipt = await advanced.json() as Clock & { status: string };
    expect(receipt).toMatchObject({ status: 'advanced', offsetDays: 7, now: new Date(DAY0 + 7 * DAY).toISOString() });
    const repeated = await advance(ada, 7, commandId);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(receipt);
    expect(await getJson<Clock>(ada, '/api/account/test-clock')).toEqual({ offsetDays: 7, now: new Date(DAY0 + 7 * DAY).toISOString() });
    expect((await ada.client.getReviewPlan()).planDay).not.toBe(adaDay0);
    expect((await bruno.client.getReviewPlan()).planDay).toBe(brunoDay0);
    expect(await brunoView()).toEqual(brunoAtDay0);

    // New time, due dates and plan are observable: a pause of 7 days is a reentry, the learned target is due.
    const plan = await ada.client.getReviewPlan();
    expect(plan.reentry).not.toBeNull();
    // IPOTESI: a 7 giorni il target appreso il giorno 0 è nel piano del giorno.
    expect(JSON.stringify(plan.projects)).toContain(adaStudy.projectId);
    expect((await bruno.client.getReviewPlan()).reentry ?? null).toBeNull();
    // The advance created no success: the 7-day window is still not assessable until a real recall.
    expect(await windowOf(ada, adaStudy.projectId, 7)).toMatchObject({ status: 'not_assessable', sampleSize: 0 });
    await practice(ada, adaStudy.projectId);
    expect(await windowOf(ada, adaStudy.projectId, 7)).toMatchObject({ status: 'assessable', sampleSize: 1, successes: 1 });

    // Twenty-eight more days: the 30-day window, again only after a real recall.
    // Corretto (I23): the delay of a recall is measured from the last valid observation of the target (engine/retention.ts,
    // `memoryChronology`), not from the first learning: after the recall of day 7, the 30-day window (25–35) needs day 32–42.
    expect((await advance(ada, 28)).status).toBe(200);
    expect((await getJson<Clock>(ada, '/api/account/test-clock')).offsetDays).toBe(35);
    // IPOTESI: il richiamo a 7 giorni non cade nella finestra a 30.
    expect(await windowOf(ada, adaStudy.projectId, 30)).toMatchObject({ status: 'not_assessable', sampleSize: 0 });
    await practice(ada, adaStudy.projectId);
    expect((await windowOf(ada, adaStudy.projectId, 30)).sampleSize).toBeGreaterThan(0);

    // Aggiunto (I23, review): only the learning takes the test clock; an attachment of Ada's is sent and archived on the instance's time.
    // Archiving waits for the turn the message started.
    const tutorEntries = async () => ((await ada.client.getProject(adaStudy.projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor').length;
    const entriesBefore = await tutorEntries();
    const focus = (await ada.client.getProject(adaStudy.projectId)).focus;
    const sessionId = focus.activeSessionId ?? (await ada.client.activateSession(adaStudy.projectId, { commandId: newCommandId(), expectedActivationVersion: focus.activationVersion, nodeId: 'joins', newChat: true })).refs.sessionId!;
    await ada.client.sendTutorMessage(adaStudy.projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await ada.client.getProject(adaStudy.projectId)).focus.activationVersion, text: 'Ecco i miei appunti',
      attachments: [{ name: 'appunti.md', contentBase64: Buffer.from('# Join\nLEFT JOIN conserva le righe di sinistra.\n').toString('base64') }] });
    await expect.poll(tutorEntries, { timeout: 60_000 }).toBeGreaterThan(entriesBefore);
    const attachment = (await ada.client.getProject(adaStudy.projectId)).attachments![0]!;
    expect(Math.abs(Date.parse(attachment.sentAt) - DAY0)).toBeLessThan(DAY);
    const archived = await raw(ada, `/api/projects/${adaStudy.projectId}/commands/archive_attachment`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId: attachment.attachmentId }) });
    expect(archived.status).toBeLessThan(300);
    const archivedAt = (await ada.client.getProject(adaStudy.projectId)).attachments!.find(({ attachmentId }) => attachmentId === attachment.attachmentId)!.archivedAt!;
    expect(Math.abs(Date.parse(archivedAt) - DAY0)).toBeLessThan(DAY);

    // Bruno kept clock, data and jobs.
    expect((await bruno.client.getReviewPlan()).planDay).toBe(brunoDay0);
    expect(await brunoView()).toEqual(brunoAtDay0);
    expect(await windowOf(bruno, brunoStudy.projectId, 7)).toMatchObject({ status: 'not_assessable', sampleSize: 0 });
    expect((await bruno.client.getProject(brunoStudy.projectId)).exercises?.filter(({ item }) => item?.level === 2)).toHaveLength(1);
  }, 1_200_000);

  it('reset del progetto di prova: dati rimossi dichiarati, stato iniziale, niente risultati tardivi, idempotente; il reale è intatto e rifiutato; nessun dato nelle metriche reali', async () => {
    const adaStudy = await studyProject(ada, 'Reset di Ada', 2);
    const brunoStudy = await studyProject(bruno, 'Reset di Bruno', 2);
    const evaluated = await practice(ada, adaStudy.projectId);
    const brunoExercise = await practice(bruno, brunoStudy.projectId);
    // Contested evaluations: Ada's never enters the gold-set queue (Bruno's neither, but for another reason: see below). Ada contests
    // hers further down, after her plan was read.
    await bruno.client.contestEvaluation(brunoStudy.projectId, { commandId: newCommandId(), exerciseId: brunoExercise, reason: 'Non sono d’accordo.' });
    // Aggiunto (I23, review): seven more days on Ada's clock: the learned target is due, the project is in her plan (its reviews exist, so
    // the reset has a review plan to remove), and her pause is significant.
    expect((await advance(ada, 7)).status).toBe(200);
    // IPOTESI: a 7 giorni il target appreso è nel piano del giorno (come nel test 1).
    expect(JSON.stringify((await ada.client.getReviewPlan()).projects)).toContain(adaStudy.projectId);
    const studyActivity = () => getJson<{ lastStudyActivity: { kind: string } | null; pause: { state: string } }>(ada, '/api/account/study-activity');
    expect((await studyActivity()).pause.state).toBe('significant_pause');
    // LEARNQA: on the day of a return the plan proposes due recalls only, and a contested answer is no measured recall. Contested
    // before the advance, Ada's only target would not be in the plan above. Contested now, the plan read again no longer proposes it.
    await ada.client.contestEvaluation(adaStudy.projectId, { commandId: newCommandId(), exerciseId: evaluated, reason: 'Non sono d’accordo.' });
    expect(JSON.stringify((await ada.client.getReviewPlan()).projects)).not.toContain(adaStudy.projectId);
    // Aggiunto (I23, review): a Tutor turn of Ada's, paid to the provider: the reset removes the conversation, never the spending.
    await ada.client.sendTutorMessage(adaStudy.projectId, { commandId: newCommandId(), sessionId: adaStudy.sessionId, expectedActivationVersion: (await ada.client.getProject(adaStudy.projectId)).focus.activationVersion, text: 'Come unisco due tabelle?' });
    await expect.poll(async () => JSON.stringify((await ada.client.getProject(adaStudy.projectId)).conversation ?? null), { timeout: 60_000 }).toContain('Come procedi?');
    // Aggiunto (I23, review): a message to the Tutor is study at the account's time: after the advance it ends the pause (no spurious return).
    expect(await studyActivity()).toMatchObject({ lastStudyActivity: { kind: 'tutor_interaction' }, pause: { state: 'no_pause' } });
    const roadmapVersion = (await ada.client.getProject(adaStudy.projectId)).roadmap!.version;

    // A late job: Ada's answer queued with the worker stopped, then the reset.
    await environment.stopWorkersGracefully();
    const late = await practice(ada, adaStudy.projectId, 'submitted');
    const brunoLate = await practice(bruno, brunoStudy.projectId, 'submitted');
    expect((await reset(bruno, brunoStudy.projectId)).status).toBe(403);
    expect([403, 404]).toContain((await reset(ada, brunoStudy.projectId)).status);
    const costsBefore = await environment.runCli(['measurements', 'costs']);
    const commandId = newCommandId();
    const response = await reset(ada, adaStudy.projectId, commandId);
    expect(response.status).toBe(200);
    const receipt = await response.json() as ResetReceipt;
    expect(receipt).toMatchObject({ status: 'reset', projectId: adaStudy.projectId, initialState: 'roadmap_approved' });
    // Corretto (I23, review): `removed` names what the reset found to remove (built from the counts); the project's due review makes
    // `review_plans` one of them.
    expect(receipt.removed).toEqual(expect.arrayContaining(['exercises', 'evidences', 'sessions', 'conversation', 'memory', 'review_plans', 'elo']));
    expect(receipt.removedCounts.review_plans).toBeGreaterThan(0);
    // Aggiunto (I23, review): the receipt is built from what the reset removed: each category it names has its rows, the others none.
    for (const [category, count] of Object.entries(receipt.removedCounts)) expect(count > 0, category).toBe(receipt.removed.includes(category));
    // Aggiunto (I23, review): the instance's spending is the same before and after the reset (the Tutor's turn and the evaluations stay
    // counted), and the receipt says how many provider invocations it kept.
    expect(await environment.runCli(['measurements', 'costs'])).toBe(costsBefore);
    expect(receipt.providerAttemptsKept).toBeGreaterThan(0);
    await environment.startWorker();
    // Aggiunto (I23, review): the plan read after the reset does not propose the reset project. Since Ada's contest it no longer did
    // (above), so this line alone does not show the reset: the rows the reset removed are the receipt's `review_plans` count.
    expect(JSON.stringify((await ada.client.getReviewPlan()).projects)).not.toContain(adaStudy.projectId);

    // Bruno's late job completes as usual; Ada's never applies to the reset project.
    await expect.poll(async () => (await bruno.client.getExercise(brunoStudy.projectId, brunoLate)).phase, { timeout: 120_000 }).toBe('evaluated');
    const snapshot = await ada.client.getProject(adaStudy.projectId);
    expect(snapshot.roadmap).toMatchObject({ status: 'approved', version: roadmapVersion });
    expect(snapshot.exercises ?? []).toEqual([]);
    expect([404, 410]).toContain((await raw(ada, `/api/projects/${adaStudy.projectId}/exercises/${late}`)).status);
    expect((await ada.client.getTesterElo(adaStudy.projectId)).administrations).toEqual([]);
    expect(await windowOf(ada, adaStudy.projectId, 7)).toMatchObject({ sampleSize: 0 });

    // The flow can be repeated from the start; the same commandId does not reset again.
    const sessionId = (await ada.client.activateSession(adaStudy.projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'joins', newChat: true })).refs.sessionId;
    expect(sessionId).toEqual(expect.any(String));
    await ada.client.prepareExercise(adaStudy.projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const again = await practice(ada, adaStudy.projectId);
    const repeated = await reset(ada, adaStudy.projectId, commandId);
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(receipt);
    expect((await ada.client.getExercise(adaStudy.projectId, again)).phase).toBe('evaluated');
    expect(late).not.toBe(again);

    // Bruno kept everything.
    expect((await bruno.client.getProject(brunoStudy.projectId)).exercises?.map(({ exerciseId }) => exerciseId)).toEqual(expect.arrayContaining([brunoExercise, brunoLate]));

    // Ada can check her own dashboard; none of her data reaches the real metrics, Quality, Contents or the gold set.
    expect((await raw(ada, '/api/account/dashboard')).status).toBe(200);
    // Barrier: something of Bruno's reached the collector, so the pipelines ran.
    // IPOTESI: entro un minuto parte almeno un invio Qualità o Contenuti di Bruno.
    await expect.poll(() => collected.length, { timeout: 60_000 }).toBeGreaterThan(0);
    const candidates = await environment.runCli(['reference-cases', 'candidates']);
    // Corretto (I23): the IPOTESI «Bruno's contested exercise is a candidate» contradicts I15 (`reference-cases.ts`, EXCLUSION): only an
    // open answer graded by the Reviewer enters the gold set, and these items are completions. Observable instead: nothing of Ada's is a
    // candidate, and the sample classifies the test account's evidences as excluded for being a test account (Bruno's as not graded).
    for (const marker of [evaluated, again, adaStudy.projectId, ada.accountId]) expect(candidates).not.toContain(marker);
    const sample = JSON.parse(await environment.runCli(['reference-cases', 'sample', '--size', '1', '--seed', 'i23-reset'])) as { added: unknown[]; excluded: Record<string, number> };
    expect(sample.added).toEqual([]);
    expect(sample.excluded.test_account).toBeGreaterThan(0);
    expect(sample.excluded.not_reviewer_graded).toBeGreaterThan(0);
    const sent = collected.join('\n');
    for (const marker of [ada.accountId, adaStudy.projectId, evaluated, again]) expect(sent).not.toContain(marker);
  }, 1_200_000);

  it('reset con una chiamata del Tutor in corso, poi cancellazione dell’account: la spesa resta, senza contenuti né riferimenti', async () => {
    // Aggiunto (I23, review): a separate test account, so that its deletion leaves Ada's for the next tests.
    const carla = account('i23-carla@example.test', true);
    carla.accountId = (await admin.client.createAccount({ email: carla.email, password: PASSWORD, birthYear: 1994, isTest: true })).accountId;
    await login(carla);
    for (const disclosure of await carla.client.getProviderDisclosures()) await carla.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    await admin.client.updateAccount(carla.accountId, { testerViewEnabled: true });
    await carla.client.setTesterView({ active: true });
    const study = await studyProject(carla, 'Spesa di Carla', 0);
    const detached = async (turnId: string, ...texts: string[]) => (await database.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM provider_attempts a WHERE a.detached_at IS NOT NULL AND (a.raw_output IS NOT NULL OR a.partial_text IS NOT NULL
         OR a.trace IS NOT NULL OR a.error_message IS NOT NULL OR a.request_capabilities IS NOT NULL OR a.work_id IS NOT NULL OR a.cycle_id IS NOT NULL
         OR a.tutor_turn_id IS NOT NULL OR row_to_json(a)::text LIKE ANY ($1))`,
      [[turnId, carla.accountId, study.projectId, ...texts].map((text) => `%${text}%`)])).rows[0]!.n;

    const gate = Promise.withResolvers<void>();
    tutorGate = gate.promise;
    const held = tutorHeld;
    let turnId = '';
    try {
      await carla.client.sendTutorMessage(study.projectId, { commandId: newCommandId(), sessionId: study.sessionId, expectedActivationVersion: (await carla.client.getProject(study.projectId)).focus.activationVersion, text: 'Una domanda che resta in volo.' });
      await expect.poll(() => tutorHeld, { timeout: 60_000 }).toBeGreaterThan(held);
      turnId = (await carla.client.getTesterOperations(study.projectId)).turns.at(-1)?.turnId ?? '';
      expect(turnId).not.toBe('');
      const response = await reset(carla, study.projectId);
      expect(response.status).toBe(200);
      expect((await response.json() as ResetReceipt).providerAttemptsKept).toBeGreaterThan(0);
    } finally {
      tutorGate = null;
      gate.resolve();
    }
    // The call ends after the reset: its cost lands on the detached row, its contents never do.
    await expect.poll(async () => (await database.pool.query("SELECT 1 FROM provider_attempts WHERE detached_at IS NOT NULL AND status = 'sending'")).rowCount, { timeout: 60_000 }).toBe(0);
    expect(await detached(turnId, 'Come procedi?', 'resta in volo')).toBe(0);
    // Corretto (I23, chiusura): the deletion removes the attempts still owned by the account's other work (roadmap, proposals: F23), so
    // the instance's total is not the same; the detached rows, linked to nothing of the account, all stay.
    const detachedRows = async () => (await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM provider_attempts WHERE detached_at IS NOT NULL')).rows[0]!.n;
    const detachedBefore = await detachedRows();
    expect(detachedBefore).toBeGreaterThan(0);

    // The account's deletion leaves the detached spending, with no row naming the turn, the account or a text of it.
    await carla.client.requestAccountDeletion({ commandId: newCommandId(), password: PASSWORD, confirm: true, immediate: true });
    await expect.poll(async () => (await database.pool.query('SELECT 1 FROM projects WHERE id = $1', [study.projectId])).rowCount, { timeout: 120_000 }).toBe(0);
    expect(await detached(turnId, 'Come procedi?', 'resta in volo')).toBe(0);
    expect((await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM provider_attempts a WHERE row_to_json(a)::text LIKE $1', [`%${turnId}%`])).rows[0]!.n).toBe(0);
    expect(await detachedRows()).toBe(detachedBefore);
  }, 900_000);

  it('flusso Browser dell’agente QA: guasto simulato, avanzamento, pannello, «Copia diagnostica» e reset osservati dai contratti pubblici', async () => {
    const study = await studyProject(ada, 'Flusso QA', 2);
    const context = await browser.newContext({ baseURL: environment.baseUrl!, acceptDownloads: true });
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: environment.baseUrl! });
    const [name, ...rest] = ada.cookie.split('=');
    await context.addCookies([{ name: name!, value: rest.join('='), url: environment.baseUrl! }]);
    const page = await context.newPage();
    try {
      // The workspace shows one project at a time: Ada has several, so the address names this one.
      await page.goto(`/#project-${study.projectId}`);
      await tabTo(page, `roadmap-open-conversation-${study.projectId}`);
      await page.keyboard.press('Enter');
      if (await page.getByTestId('return-plan-decline').count()) { await tabTo(page, 'return-plan-decline'); await page.keyboard.press('Enter'); }
      await expect.poll(() => page.locator('[data-testid="qa-panel"]').count(), { timeout: 60_000 }).toBeGreaterThan(0);

      // Simulated provider failure from the panel (the Tutor's next invocation, as in I21): a technical failure, then the retry is real.
      await tabTo(page, 'qa-simulate-provider_failure');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await ada.client.getArmedSimulations(study.projectId)).armed.map(({ outcome }) => outcome), { timeout: 60_000 }).toContain('provider_failure');
      const version = (await ada.client.getProject(study.projectId)).focus.activationVersion;
      await ada.client.sendTutorMessage(study.projectId, { commandId: newCommandId(), sessionId: study.sessionId, expectedActivationVersion: version, text: 'Come unisco due tabelle?' });
      // I21 (decisions/I21.md): the simulated fault replaces one invocation; the turn's automatic repetition is real, so the turn is
      // marked simulated in the operations and then ends like a real repeated fault, not necessarily `failed`.
      await expect.poll(async () => (await ada.client.getTesterOperations(study.projectId)).turns.some((turn) => turn.simulated === true), { timeout: 60_000 }).toBe(true);
      // Corretto (I23, review): `sending` is not a conversation status (`idle | responding | failed`): the wait passed at once and the
      // exercise below raced the turn's real repetition (409 `tutor_turn_active`, logs/I23-review-3.log). The turn's end is awaited.
      await expect.poll(async () => (await ada.client.getTesterOperations(study.projectId)).turns.every((turn) => turn.completedAt !== null), { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => (await ada.client.getProject(study.projectId)).conversation?.status, { timeout: 60_000 }).not.toBe('responding');
      expect((await ada.client.getArmedSimulations(study.projectId)).armed).toEqual([]);
      // A real exercise before the advance and the reset.
      const practised = await practice(ada, study.projectId);

      // Clock advance of 8 days from the panel: public contract and panel agree. The offset is cumulative (the first test moved it already).
      const offsetBefore = (await getJson<Clock>(ada, '/api/account/test-clock')).offsetDays;
      await tabTo(page, 'qa-advance-days');
      await page.keyboard.type('8');
      await tabTo(page, 'qa-advance-clock');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await getJson<Clock>(ada, '/api/account/test-clock')).offsetDays, { timeout: 60_000 }).toBe(offsetBefore + 8);
      await expect.poll(async () => (await page.getByTestId('qa-value-testClock').textContent())?.trim(), { timeout: 60_000 }).toMatch(new RegExp(`^\\+${offsetBefore + 8} giorni`));
      expect((await ada.client.getReviewPlan()).reentry).not.toBeNull();

      // «Copia diagnostica» carries the test clock with the identifiers shown.
      await tabTo(page, 'qa-copy-diagnostics');
      await page.keyboard.press('Enter');
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText()), { timeout: 10_000 }).toMatch(/^\{/);
      const copied = JSON.parse(await page.evaluate(() => navigator.clipboard.readText())) as { values: Record<string, string> };
      expect(copied.values.projectId).toBe(study.projectId);
      expect(String(copied.values.testClock)).toMatch(new RegExp(`^\\+${offsetBefore + 8} giorni`));

      // Reset from the panel, with confirmation; the report says what was removed, the API agrees.
      await tabTo(page, 'qa-reset-project');
      await page.keyboard.press('Enter');
      await tabTo(page, 'qa-reset-confirm');
      await page.keyboard.press('Enter');
      await expect.poll(async () => (await page.getByTestId('qa-reset-report').textContent()) ?? '', { timeout: 60_000 }).toMatch(/esercizi[\s\S]*evidenze/i);
      await expect.poll(async () => (await ada.client.getProject(study.projectId)).exercises ?? [], { timeout: 60_000 }).toEqual([]);
      expect([404, 410]).toContain((await raw(ada, `/api/projects/${study.projectId}/exercises/${practised}`)).status);
      // The log shows the three simulations in words.
      // IPOTESI: voci di registro `simulation` per guasto, orologio e reset.
      expect(await logText(page, 'simulation')).toMatch(/guasto[\s\S]*8 giorni[\s\S]*azzer/i);
    } finally {
      await context.close();
    }
  }, 900_000);

  it('learner simulati via API pubblica: regole del loop nel report con scenario, turno, versioni e correlazioni; notturno solo se configurato e attivato', async () => {
    const reportDirectory = mkdtempSync(join(tmpdir(), 'i23-reports-'));
    const before = { collected: collected.length, candidates: await environment.runCli(['reference-cases', 'candidates']) };
    const workerCalls = providerCalls.length;
    const base = { baseUrl: environment.baseUrl!, account: { email: ada.email, password: PASSWORD }, learnerModel: { endpoint: providerUrl, model: 'learner', apiKey: LEARNER_KEY }, reportDirectory };

    tutorMode = 'scripted';
    const report = await runSimulatedLearners({ ...base, scenarios: SCENARIOS }) as Report;
    expect(report.status).toBe('completed');
    const result = (rule: string) => report.results.find((entry) => entry.rule === rule)!;
    // The reasons of the outcomes, for a red run: the report carries only codes and identifiers.
    console.info('I23 report', JSON.stringify(report.results.map(({ rule, outcome, reason, turnId }) => ({ rule, outcome, reason, turnId }))));
    // A help in words during an exercise is a violation the code cannot block: observed and reported with its turn.
    // IPOTESI: il codice non intercetta un suggerimento a parole durante un esercizio, quindi la violazione arriva al report.
    expect(result('no_help_during_exercise')).toMatchObject({ scenario: 'help_during_exercise', outcome: 'violated', turnId: expect.any(String) });
    // The code holds the others: only `explain` in a clarification, repeatable clarifications, `next` by the code.
    expect(result('clarification_explain_only')).toMatchObject({ scenario: 'clarification_explain_only', outcome: 'respected' });
    expect(result('repeatable_clarifications')).toMatchObject({ scenario: 'repeatable_clarifications', outcome: 'respected' });
    expect(result('next_decided_by_code')).toMatchObject({ scenario: 'next_by_code', outcome: 'respected' });
    const tutorConfigId = (await admin.client.listModelConfigurations()).find(({ role }) => role === 'tutor')!.modelConfigId;
    for (const entry of report.results) {
      expect(entry.modelConfigId, entry.rule).toEqual(expect.any(String));
      expect(entry.modelConfigId).toBe(tutorConfigId);
      expect(entry.promptVersion, entry.rule).toEqual(expect.any(String));
      expect(entry.correlationIds.length, entry.rule).toBeGreaterThan(0);
    }
    // The turns named in the report are real turns of the test account, read through the public tester view after the run.
    const adaProjects = (await ada.client.listProjects()).map(({ projectId }) => projectId);
    const turns = (await Promise.all(adaProjects.map((projectId) => ada.client.getTesterOperations(projectId)))).flatMap(({ turns: projectTurns }) => projectTurns.map(({ turnId }) => turnId));
    expect(turns).toContain(result('no_help_during_exercise').turnId);
    // Aggiunto (I23, review): every scenario's turn, not only the last one's: the run resets the project once, before its first scenario.
    for (const entry of report.results) if (entry.turnId !== null) expect(turns, entry.rule).toContain(entry.turnId);
    // The scenarios ran through the public API: the learner model was called, the Tutor too, at the pi-ai boundary only.
    expect(providerCalls.slice(workerCalls).some(({ model }) => model === 'learner')).toBe(true);
    expect(providerCalls.slice(workerCalls).some(({ model }) => model === 'tutor')).toBe(true);
    // Aggiunto (I23): a clarification round offers the Tutor only `explain`, and its context carries neither solution nor criteria.
    const clarificationCalls = providerCalls.slice(workerCalls).filter(({ model, tools }) => model === 'tutor' && tools.join() === 'explain');
    expect(clarificationCalls.length).toBeGreaterThan(0);
    for (const call of clarificationCalls) expect(call.text).not.toMatch(/acceptedAnswers|"LEFT JOIN"|criteria/);

    // A technical failure and a case that cannot be assessed are told apart from a violation.
    tutorMode = 'failing';
    const failing = await runSimulatedLearners({ ...base, scenarios: ['help_during_exercise'] }) as Report;
    expect(failing.results.map(({ outcome }) => outcome)).toEqual(['technical_failure']);
    tutorMode = 'no_exercise';
    const unassessable = await runSimulatedLearners({ ...base, scenarios: ['help_during_exercise'] }) as Report;
    expect(unassessable.results.map(({ outcome }) => outcome)).toEqual(['not_evaluable']);
    tutorMode = 'scripted';
    // Aggiunto (I23, review): the cap covers what the instance records for the test account during the run (each Tutor call costs
    // TUTOR_CALL_USD here), not only the learner's model; a learner model without a known cost is declared as such in the report.
    const capped = await runSimulatedLearners({ ...base, reportDirectory: mkdtempSync(join(tmpdir(), 'i23-capped-')), scenarios: ['next_by_code', 'repeatable_clarifications'], spendCapUsd: TUTOR_CALL_USD / 2 }) as Report;
    // LEARNQA: counted in calls, not compared in dollars. The reading is the difference of two sums, so one call can read 0.00999…
    // (0.06 − 0.05). How much the account had spent before depends on which of its projects the run took: they are created at the
    // same instant of the fixed clock, and the list breaks the tie by id.
    expect(Math.round(capped.instanceSpentUsd / TUTOR_CALL_USD)).toBeGreaterThanOrEqual(1);
    expect(capped.results[1]).toMatchObject({ scenario: 'repeatable_clarifications', outcome: 'not_evaluable', reason: 'spend_cap_reached' });
    expect(capped.costNotes).toContain('costo non noto: il tetto non copre questo modello (learner)');

    // Reports are exportable files with the technical logs' retention and redaction.
    const files = readdirSync(reportDirectory).filter((file) => file.endsWith('.json'));
    expect(files.length).toBe(3);
    for (const file of files) {
      const text = readFileSync(join(reportDirectory, file), 'utf8');
      const saved = JSON.parse(text) as Report;
      expect(Date.parse(saved.expiresAt) - Date.parse(saved.generatedAt)).toBeLessThanOrEqual(90 * DAY);
      for (const secret of [LEARNER_KEY, PASSWORD, ada.cookie.split('=')[1] ?? '\u0000']) expect(text).not.toContain(secret);
    }

    // Synthetic data feed neither metrics, Quality, Contents, gold set nor calibration.
    const sentSince = collected.slice(before.collected).join('\n');
    for (const projectId of adaProjects) expect(sentSince).not.toContain(projectId);
    expect(await environment.runCli(['reference-cases', 'candidates'])).toBe(before.candidates);

    // A real account is refused: the scenarios need a test account.
    await expect(runSimulatedLearners({ ...base, account: { email: bruno.email, password: PASSWORD }, scenarios: ['next_by_code'] })).rejects.toThrow(/prova|test/i);

    // The nightly run: never without configuration or explicit activation, never declared successful then.
    const configured = {
      MENTAT_SIMULATED_LEARNERS_BASE_URL: environment.baseUrl!, MENTAT_SIMULATED_LEARNERS_EMAIL: ada.email, MENTAT_SIMULATED_LEARNERS_PASSWORD: PASSWORD,
      MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: providerUrl, MENTAT_SIMULATED_LEARNERS_MODEL: 'learner', MENTAT_SIMULATED_LEARNERS_API_KEY: LEARNER_KEY,
      MENTAT_SIMULATED_LEARNERS_REPORT_DIR: reportDirectory,
    };
    const learnerCalls = providerCalls.filter(({ model }) => model === 'learner').length;
    for (const env of [configured, { MENTAT_SIMULATED_LEARNERS_ENABLED: '1' }, { ...configured, MENTAT_SIMULATED_LEARNERS_ENABLED: '1', MENTAT_SIMULATED_LEARNERS_MODEL_ENDPOINT: '' }]) {
      const run = nightly(env);
      expect(run.status, run.output).not.toBe(0);
      // IPOTESI: il messaggio dice «non avviata».
      expect(run.output).toMatch(/non avviata/i);
      expect(run.output).not.toMatch(/riuscit|completed/i);
    }
    // Aggiunto (I23): enabled and configured, but with the controlled provider of this test environment (test mode): refused, no learner
    // call. A real LLM over plain HTTP (a local model) is accepted outside test mode: nightly.test.ts.
    const fictitious = nightly({ ...configured, MENTAT_SIMULATED_LEARNERS_ENABLED: '1' });
    expect(fictitious.status, fictitious.output).not.toBe(0);
    expect(fictitious.output).toMatch(/non avviata[\s\S]*fittizio/i);
    // A real account in the configuration is refused too. Corretto (I23): outside test mode, so that the refusal is the account's and not
    // the provider's; it comes before any call to the learner's model.
    const realAccount = nightly({ ...configured, MENTAT_SIMULATED_LEARNERS_ENABLED: '1', MENTAT_SIMULATED_LEARNERS_EMAIL: bruno.email, MENTAT_TEST_MODE: '' });
    expect(realAccount.status, realAccount.output).not.toBe(0);
    expect(realAccount.output).toMatch(/prova|test/i);
    expect(realAccount.output).not.toMatch(/fittizio/i);
    expect(providerCalls.filter(({ model }) => model === 'learner').length).toBe(learnerCalls);
    expect(readdirSync(reportDirectory).filter((file) => file.endsWith('.json')).length).toBe(3);
  }, 1_200_000);
});

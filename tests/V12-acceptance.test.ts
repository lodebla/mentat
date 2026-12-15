// File: tests/V12-acceptance.test.ts
// Acceptance test di V12, dal ticket e dalla spec Review.
//
// Reali (integration/mvp): PATCH /api/admin/accounts/:id `{ active }` (SDK `updateAccount`), CLI `deactivate-account` e
// `reactivate-account`, login rifiutato con 403 `account_deactivated`; GET /api/review-plan; GET /api/account/reminder-preferences
// (`delivery.lastCheckedAt`); comandi `set_reminder_preferences`, `set_push_subscription`, `set_review_duration`; cattura SMTP (V06) e
// servizio push dietro il confine di egress di test (V08); GET /api/projects/:id/memory?atSeq=; il worker valuta i promemoria all'avvio.
// API esercitate:
// - piano «se… allora» di V10: GET /api/account/return-plan e POST /api/commands/save_return_plan { commandId, text };
// - una sessione aperta prima della disattivazione non legge né comanda più (401 o 403) e non cambia preferenze;
// - la riattivazione non scrive fatti nel log del progetto; un primo accesso dopo una sospensione oltre la soglia di pausa è un rientro
//   (V07) costruito dalle scadenze originali;
// - un invio push rifiutato dal servizio (503) resta un lavoro del worker ritentato più tardi (riavvio o backoff): il ritentativo è il
//   «lavoro preparato prima della disattivazione» che deve ricontrollare l'account immediatamente prima dell'invio;
// - `environment.restart()` riavvia anche i worker fermati con `stopWorkersGracefully()`.
import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { performance } from 'node:perf_hooks';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, seedStudyPass, vapidKeys, type TestEgressBoundary, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';
import { isProjectSnapshotEventType } from '../apps/web/src/lib/project-events';

type Jar = { cookie: string };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; targetRevision: string; memory: { status: string; dueAt: string | null; lastMemoryReviewAt: string | null } & Record<string, unknown> };
type ReviewPlan = { version: number; planDay: string; budgetSeconds: number; projects: { projectId: string; items: { targetId: string; reason: string }[] }[]; reentry: { eventId: string } | null };
type ReminderPreferences = {
  enabled: boolean; channel: 'email' | 'push' | null; localTime: string | null; timeZone: string; availableChannels: string[];
  delivery: { lastCheckedAt: string | null; state: string; unansweredCount: number };
};
type Learner = { identifier: string; jar: Jar; client: MentatClient; accountId: string; projectId: string };
type PushDelivery = { path: string; status: number; arrivedAt: number };

const ADMIN_EMAIL = 'v12-admin@example.test';
const PASSWORD = 'a-long-v12-password';
const RETURN_PLAN = 'chiudo il portatile la sera';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-01-05T07:00:00.000Z');
/** Reminders at 09:00 UTC: no daylight saving in the way. */
const at = (day: number, hour: number, minute = 0) => new Date(DAY0 + day * DAY + (hour - 7) * HOUR + minute * 60_000);
const planDayOf = (day: number) => new Date(DAY0 + day * DAY).toISOString().slice(0, 10);
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();

let now = new Date(DAY0);
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;
let pushCapture: { origin: string; egress: TestEgressBoundary; deliveries: PushDelivery[]; refused: Set<string>; close(): Promise<void> } | undefined;
let adminJar: Jar = { cookie: '' };
let admin: MentatClient;
const learners: Learner[] = [];

function fetchWith(jar: Jar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.cookie) headers.set('cookie', jar.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

const recallItem = {
  itemId: 'v12-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'roadmap') {
      output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: { ...recallItem, itemId: preparation.itemId ?? recallItem.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1' } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

// SMTP capture at the system boundary (same protocol subset as tests/V06-acceptance.test.ts).
async function createSmtpCapture(): Promise<{ url: string; messages: string[]; close(): Promise<void> }> {
  const messages: string[] = [];
  const server = createTcpServer((socket) => {
    let buffer = '';
    let receiving = false;
    socket.write('220 mentat-test ESMTP\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (receiving) {
          const end = buffer.indexOf('\r\n.\r\n');
          if (end < 0) return;
          messages.push(buffer.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
          buffer = buffer.slice(end + 5);
          receiving = false;
          socket.write('250 message accepted\r\n');
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd < 0) return;
        const line = buffer.slice(0, lineEnd).toUpperCase();
        buffer = buffer.slice(lineEnd + 2);
        if (line.startsWith('DATA')) { receiving = true; socket.write('354 end with <CR><LF>.<CR><LF>\r\n'); }
        else if (line.startsWith('QUIT')) { socket.write('221 closing connection\r\n'); socket.end(); return; }
        else socket.write('250 mentat-test\r\n');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The SMTP capture did not bind.');
  return { url: `smtp://127.0.0.1:${address.port}`, messages, close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())) };
}

function browserSubscription(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

/** Push service at the system boundary (as V08): records every arrival with its monotonic time; a refused path answers 503. */
async function createPushCapture() {
  const deliveries: PushDelivery[] = [];
  const refused = new Set<string>();
  const server = await createTestHttpsOrigin({ 'push.example.test': '93.184.216.34' }, (request, response) => {
    request.resume();
    request.on('end', () => {
      const path = request.url ?? '';
      const status = refused.has(path) ? 503 : 201;
      deliveries.push({ path, status, arrivedAt: performance.now() });
      response.writeHead(status).end();
    });
  });
  return { origin: 'https://push.example.test', egress: server.egress, deliveries, refused, close: server.close };
}

async function getJson<T>(path: string, jar: Jar): Promise<T> {
  const response = await fetchWith(jar)(`${environment!.baseUrl}${path}`);
  expect(response.status).toBe(200);
  return await response.json() as T;
}

function learnerCommand(command: string, body: object, jar: Jar): Promise<Response> {
  return fetchWith(jar)(`${environment!.baseUrl}/api/commands/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function start(options: Partial<TestEnvironmentOptions>): Promise<void> {
  now = new Date(DAY0);
  learners.length = 0;
  adminJar = { cookie: '' };
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now }, ...options });
  admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
  if (smtp) {
    await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
    const token = smtp.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error('The verification email did not contain its one-time token.');
    await admin.verifyEmail({ token });
    await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
    smtp.messages.length = 0;
  }
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
    await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
}

/** A learner created by the administrator, with a project whose two targets were learned at DAY0 and reminders at 09:00 UTC. */
async function enrol(email: string, username: string | null, channel: 'email' | 'push'): Promise<Learner> {
  const account = await admin.createAccount({ email, ...(username ? { username } : {}), password: PASSWORD, birthYear: 1995 });
  if (smtp) {
    await expect.poll(() => smtp!.messages.filter((message) => message.includes(email)).length).toBeGreaterThan(0);
    const token = smtp.messages.filter((message) => message.includes(email)).at(-1)?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
    if (!token) throw new Error('The learner verification email did not contain its one-time token.');
    await admin.verifyEmail({ token });
  }
  const identifier = username ?? email;
  const jar: Jar = { cookie: '' };
  const client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(jar) });
  await client.login({ identifier, password: PASSWORD });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Join ${identifier}`, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  const preparations: AcceptedReceipt[] = [];
  for (const targetId of [...TARGET_IDS, ...TARGET_IDS]) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
  }, { timeout: 120_000 }).toBe(true);
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const learner: Learner = { identifier, jar, client, accountId: account.accountId, projectId };
  for (const targetId of TARGET_IDS) await answer(learner, targetId);
  if (channel === 'push') {
    const subscribed = await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: browserSubscription(`${pushCapture!.origin}/push/${identifier}`) }, jar);
    expect(subscribed.status).toBe(200);
  }
  const reminder = await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel, localTime: '09:00', timeZone: 'UTC' }, jar);
  expect(reminder.status).toBe(200);
  await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
  learners.push(learner);
  return learner;
}

async function answer(learner: Learner, targetId: string): Promise<void> {
  const { client, projectId } = learner;
  // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function signIn(learner: Learner): Promise<void> {
  learner.jar.cookie = '';
  learner.client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(learner.jar) });
  await learner.client.login({ identifier: learner.identifier, password: PASSWORD });
}

/** Moves the clock and restarts web and worker; the administrator and the learners still active sign in again (an access, not study). */
async function travelTo(instant: Date, suspended: readonly Learner[] = []): Promise<void> {
  now = instant;
  await environment!.restart();
  adminJar.cookie = '';
  admin = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
  for (const learner of learners) if (!suspended.includes(learner)) await signIn(learner);
}

async function historyOf(learner: Learner): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await learner.client.getProjectEventHistory(learner.projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    before = page.nextBefore;
  }
}

/**
 * The stored facts of a history. The history route shows the project-snapshot events (creation, archive) with the project as it is now,
 * so their `data` follows every later fact by design (a background pool preparation queued before the suspension may still end before it):
 * compared without it.
 */
const storedFacts = (history: readonly HistoryEvent[]) =>
  history.map((event) => (isProjectSnapshotEventType(event.type) ? { ...event, data: 'current project snapshot' } : event));

async function memoryAt(learner: Learner, atSeq?: number): Promise<MemoryEntry[]> {
  const seq = atSeq ?? Math.max(0, ...(await historyOf(learner)).map(({ seq: value }) => value));
  return (await getJson<{ memory: MemoryEntry[] }>(`/api/projects/${learner.projectId}/memory?atSeq=${seq}`, learner.jar)).memory;
}

/** The learner's reminder preferences without the delivery state, which the worker's checks move on their own. */
const preferencesOf = async (learner: Learner) => {
  const preferences: Partial<ReminderPreferences> = await getJson<ReminderPreferences>('/api/account/reminder-preferences', learner.jar);
  delete preferences.delivery;
  return preferences;
};
const mailsTo = (email: string) => smtp!.messages.filter((message) => message.includes(email));
const pushesTo = (learner: Learner) => pushCapture!.deliveries.filter(({ path }) => path === `/push/${learner.identifier}`);

/** Waits until the worker has checked this learner's reminders at the current instant (a pass of the reminder work happened). */
async function checkedNow(learner: Learner): Promise<void> {
  await expect.poll(async () => (await getJson<ReminderPreferences>('/api/account/reminder-preferences', learner.jar)).delivery.lastCheckedAt, { timeout: 60_000 })
    .toBe(now.toISOString());
}

async function setActive(learner: Learner, active: boolean): Promise<void> {
  const updated = await admin.updateAccount(learner.accountId, { active });
  expect(updated).toMatchObject({ active });
}

describe('V12 acceptance: un account disattivato non riceve piani né promemoria, ritrova i dati intatti e riparte dalle scadenze originali', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
    await smtp?.close();
    smtp = undefined;
    await pushCapture?.close();
    pushCapture = undefined;
  }, 60_000);

  afterAll(async () => {
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  });

  it('email: niente piani né promemoria durante la sospensione, dati intatti, riattivazione senza scadenze spostate né evidenze, ripetizioni idempotenti', async () => {
    smtp = await createSmtpCapture();
    await start({ smtp: { url: smtp.url, from: 'no-reply@example.test' }, limits: { reminders: { maxPerDay: 1, stopAfterUnanswered: 3 } } });
    const suspended = await enrol('v12-sospeso@example.test', null, 'email');
    const control = await enrol('v12-attivo@example.test', null, 'email');
    expect((await learnerCommand('save_return_plan', { commandId: newCommandId(), text: RETURN_PLAN }, suspended.jar)).status).toBeLessThan(300);
    smtp.messages.length = 0;

    // What the learner owns before the suspension.
    const historyBefore = await historyOf(suspended);
    const lastSeqBefore = Math.max(...historyBefore.map(({ seq }) => seq));
    const memoryBefore = await memoryAt(suspended);
    expect(memoryBefore.map(({ memory }) => memory.status)).toEqual(['scheduled', 'scheduled']);
    const preferencesBefore = await preferencesOf(suspended);
    const returnPlanBefore = await getJson<unknown>('/api/account/return-plan', suspended.jar);
    const budgetBefore = (await getJson<ReviewPlan>('/api/review-plan', suspended.jar)).budgetSeconds;

    // Day 30, 07:00: both learners have reviews due. Two concurrent deactivations and the CLI one are the same suspension.
    await travelTo(at(30, 7));
    const staleJar: Jar = { cookie: suspended.jar.cookie };
    await Promise.all([setActive(suspended, false), setActive(suspended, false)]);
    await environment!.runCli(['deactivate-account', '--email', 'v12-sospeso@example.test']);
    expect((await admin.listAccounts()).find(({ accountId }) => accountId === suspended.accountId)).toMatchObject({ active: false });

    // The open session neither reads the plan nor changes preferences; signing in is refused in words.
    expect([401, 403]).toContain((await fetchWith(staleJar)(`${environment!.baseUrl}/api/review-plan`)).status);
    expect([401, 403]).toContain((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: false, channel: null, localTime: null }, staleJar)).status);
    const refused = await fetch(`${environment!.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: suspended.identifier, password: PASSWORD }) });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: 'account_deactivated' });

    // 09:05 on two days: the reminder work runs (the active learner receives one each day), the suspended learner receives nothing.
    for (const day of [30, 31]) {
      await travelTo(at(day, 9, 5), [suspended]);
      await checkedNow(control);
      await expect.poll(() => mailsTo('v12-attivo@example.test').length, { timeout: 60_000 }).toBe(day - 29);
      expect(mailsTo('v12-sospeso@example.test')).toEqual([]);
    }

    // Day 33, 07:00: two concurrent reactivations and the CLI one.
    await travelTo(at(33, 7), [suspended]);
    await Promise.all([setActive(suspended, true), setActive(suspended, true)]);
    await environment!.runCli(['reactivate-account', '--email', 'v12-sospeso@example.test']);
    await signIn(suspended);

    // Nothing was planned on the suspended days, every earlier fact is intact, and no evidence or study was synthesised.
    const historyBack = await historyOf(suspended);
    const factsBack = storedFacts(historyBack);
    for (const event of storedFacts(historyBefore)) expect(factsBack.find(({ seq }) => seq === event.seq)).toEqual(event);
    const newer = historyBack.filter(({ seq }) => seq > lastSeqBefore);
    for (const day of [31, 32]) expect(newer.filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === planDayOf(day))).toEqual([]);
    for (const type of ['exercise_evaluation_completed', 'study_activity_recorded', 'review_session_started']) expect(newer.filter((event) => event.type === type)).toEqual([]);
    expect(await memoryAt(suspended, lastSeqBefore)).toEqual(memoryBefore);
    expect(await memoryAt(suspended)).toEqual(memoryBefore);
    expect(await preferencesOf(suspended)).toEqual(preferencesBefore);
    expect(await getJson<unknown>('/api/account/return-plan', suspended.jar)).toEqual(returnPlanBefore);

    // The next plan reads the real time gone from the original due dates: a return, both targets due, no memory moved. A return's plan
    // proposes one recall per concept (V07): one of the two due targets of «joins», the other left to the distribution after the sample.
    const plan = await getJson<ReviewPlan>('/api/review-plan', suspended.jar);
    expect(plan.planDay).toBe(planDayOf(33));
    expect(plan.budgetSeconds).toBe(budgetBefore);
    expect(plan.reentry).not.toBeNull();
    const proposed = plan.projects.find(({ projectId }) => projectId === suspended.projectId)?.items ?? [];
    expect(proposed.map(({ reason }) => reason)).toEqual(['due']);
    expect(TARGET_IDS).toContain(proposed[0]!.targetId);
    for (const entry of await memoryAt(suspended)) {
      const before = memoryBefore.find(({ targetId }) => targetId === entry.targetId)!;
      expect(entry.memory.dueAt).toBe(before.memory.dueAt);
      expect(entry.memory.lastMemoryReviewAt).toBe(before.memory.lastMemoryReviewAt);
      expect(Date.parse(entry.memory.dueAt!)).toBeLessThanOrEqual(at(33, 7).getTime());
    }

    // Repeating the cycle the same day changes nothing: same plan version, one return, one plan per day, the same preferences.
    const versionsOfToday = async () => (await historyOf(suspended)).filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === planDayOf(33)).length;
    const todayVersions = await versionsOfToday();
    for (let cycle = 0; cycle < 2; cycle += 1) {
      await setActive(suspended, false);
      await setActive(suspended, true);
    }
    await setActive(suspended, true);
    await signIn(suspended);
    const again = await getJson<ReviewPlan>('/api/review-plan', suspended.jar);
    expect(again.version).toBe(plan.version);
    expect(again.reentry!.eventId).toBe(plan.reentry!.eventId);
    expect(await versionsOfToday()).toBe(todayVersions);
    expect((await historyOf(suspended)).filter(({ type }) => type === 'review_reentry_recorded')).toHaveLength(1);
    expect(await preferencesOf(suspended)).toEqual(preferencesBefore);

    // Reminders resume with the kept preferences: exactly one at 09:05, however many times the account was reactivated.
    await travelTo(at(33, 9, 5));
    await checkedNow(suspended);
    await expect.poll(() => mailsTo('v12-sospeso@example.test').length, { timeout: 60_000 }).toBe(1);
    expect(mailsTo('v12-sospeso@example.test')[0]).toContain(RETURN_PLAN);

    // Only a later pedagogical event moves a due date, and only its own target's.
    await answer(suspended, 't1');
    const afterStudy = await memoryAt(suspended);
    expect(afterStudy.find(({ targetId }) => targetId === 't1')!.memory.dueAt).not.toBe(memoryBefore.find(({ targetId }) => targetId === 't1')!.memory.dueAt);
    expect(afterStudy.find(({ targetId }) => targetId === 't2')).toEqual(memoryBefore.find(({ targetId }) => targetId === 't2'));
  }, 1_200_000);

  it('push: lavori pendenti a worker fermo e un invio preparato e ritentato dopo la disattivazione non raggiungono il learner', async () => {
    pushCapture = await createPushCapture();
    await start({ push: { ...vapidKeys(), subject: 'mailto:operator@example.test', endpointOrigins: [pushCapture.origin] }, egress: pushCapture.egress, limits: { reminders: { maxPerDay: 1, stopAfterUnanswered: 3 } } });
    const suspended = await enrol('v12-push@example.test', 'v12push', 'push');
    const control = await enrol('v12-controllo@example.test', 'v12controllo', 'push');
    const historyBefore = await historyOf(suspended);
    const lastSeqBefore = Math.max(...historyBefore.map(({ seq }) => seq));
    const memoryBefore = await memoryAt(suspended);
    const preferencesBefore = await preferencesOf(suspended);

    // Work already planned becomes executable while the worker is down; the account is suspended before the worker comes back.
    await travelTo(at(30, 7));
    await environment!.stopWorkersGracefully();
    await setActive(suspended, false);
    await travelTo(at(30, 9, 5), [suspended]);
    await checkedNow(control);
    await expect.poll(() => pushesTo(control).filter(({ status }) => status === 201).length, { timeout: 60_000 }).toBe(1);
    expect(pushesTo(suspended)).toEqual([]);

    // Day 31: active again; the push service refuses both learners' deliveries, so each reminder stays prepared and pending.
    await travelTo(at(31, 7), [suspended]);
    await setActive(suspended, true);
    await signIn(suspended);
    pushCapture.refused.add(`/push/${suspended.identifier}`);
    pushCapture.refused.add(`/push/${control.identifier}`);
    await travelTo(at(31, 9, 5));
    await expect.poll(() => pushesTo(suspended).length, { timeout: 60_000 }).toBeGreaterThan(0);
    expect(pushesTo(suspended).every(({ status }) => status === 503)).toBe(true);
    await expect.poll(() => pushesTo(control).filter(({ status }) => status === 503).length, { timeout: 60_000 }).toBeGreaterThan(0);

    // The suspension lands while that delivery waits for its retry: from this moment nothing reaches the push service for the learner.
    // The control's refused delivery is retried at 09:35 (after `retryAfterFailureMinutes`): the learner's would have been as well.
    await setActive(suspended, false);
    const blockedAt = performance.now();
    pushCapture.refused.clear();
    for (const [instant, controlDelivered] of [[at(31, 9, 35), 2], [at(31, 12), 2], [at(32, 9, 5), 3]] as const) {
      await travelTo(instant, [suspended]);
      await checkedNow(control);
      await expect.poll(() => pushesTo(control).filter(({ status }) => status === 201).length, { timeout: 60_000 }).toBe(controlDelivered);
    }
    expect(pushesTo(suspended).filter(({ arrivedAt }) => arrivedAt > blockedAt)).toEqual([]);

    // Back on day 33: data intact, nothing planned on day 32, no evidence; exactly one new reminder, never the stale one as well.
    await travelTo(at(33, 7), [suspended]);
    await setActive(suspended, true);
    await signIn(suspended);
    expect(await preferencesOf(suspended)).toEqual(preferencesBefore);
    const historyBack = await historyOf(suspended);
    const factsBack = storedFacts(historyBack);
    for (const event of storedFacts(historyBefore)) expect(factsBack.find(({ seq }) => seq === event.seq)).toEqual(event);
    const newer = historyBack.filter(({ seq }) => seq > lastSeqBefore);
    expect(newer.filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === planDayOf(32))).toEqual([]);
    expect(newer.filter(({ type }) => type === 'exercise_evaluation_completed')).toEqual([]);
    expect(await memoryAt(suspended)).toEqual(memoryBefore);
    const reactivatedAt = performance.now();
    await travelTo(at(33, 9, 5));
    await checkedNow(suspended);
    await expect.poll(() => pushesTo(suspended).filter(({ arrivedAt, status }) => arrivedAt > reactivatedAt && status === 201).length, { timeout: 60_000 }).toBe(1);
    expect(pushesTo(suspended).filter(({ arrivedAt }) => arrivedAt > blockedAt && arrivedAt <= reactivatedAt)).toEqual([]);
  }, 1_200_000);
});

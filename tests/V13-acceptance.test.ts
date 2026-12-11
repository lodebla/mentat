// File: tests/V13-acceptance.test.ts
// Acceptance test di V13, da ticket e spec.
//
// Reali (integration/mvp): flusso di review di V09/V12 (`getReviewPlan` con `version`, `reentry`; `startQuickReview` e `continueReview`
// → `ReviewOfferReceipt` con `outcome`, `refs.sessionId`, `reviewIds`; `nextReview`); `setReviewDuration`; `set_reminder_preferences`,
// `set_push_subscription` (push dietro il confine egress di test, V08); `saveReturnPlan`; `GET /api/projects/:id/memory?atSeq=`;
// `getProjectEventHistory`; export F22 (ZIP con `data/<categoria>.json` = `{ schemaVersion, category, records }`); cancellazione F23
// (`POST /api/commands/request_account_deletion { password, confirm, immediate }`, `mentat deletion-log --json`); `mentat erase --project`
// e `--return-plan`; `mentat retention apply`; rimozione telemetrica I16 (`POST /api/commands/request_telemetry_deletion`).
// Ipotesi verificate:
// - l'export contiene le sessioni lampo e «Ripassa ancora» con il loro `reviewId` e `mode` (`quick` | `voluntary`), anche quando non
//   appartengono a un piano, e le policy referenziate dalle istantanee con `schedulerPolicyVersion` e `configuration` completa (pesi);
// - con quattro target scaduti la sessione lampo (2 minuti, item da 60 s) non li esaurisce e «Ripassa ancora» ne avvia un'altra.
import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { inflateRawSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, seedStudyPass, vapidKeys, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

type Jar = { cookie: string };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Learner = { email: string; jar: Jar; client: MentatClient; accountId: string; projectId: string };
type Category = { records: Record<string, unknown>[] };

const ADMIN_EMAIL = 'v13-admin@example.test';
const PASSWORD = 'a-long-v13-password';
const RETURN_PLAN = 'finisco di cenare';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DAY0 = Date.parse('2026-02-02T07:00:00.000Z');
const TARGET_IDS = ['t1', 't2', 't3', 't4'];
const performanceId = crypto.randomUUID();
const PERSISTENT = ['memory_snapshots', 'review_reentries', 'study_activity', 'return_plan', 'preferences'];

let now = new Date(DAY0);
let environment: TestEnvironment | undefined;
let providerUrl = '';
let adminJar: Jar = { cookie: '' };
let admin: MentatClient;
let push: { origin: string; deliveries: string[]; refused: Set<string>; close(): Promise<void> } | undefined;
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;
const learners: Learner[] = [];

// SMTP capture at the system boundary (same protocol subset as tests/V12-acceptance.test.ts): the email channel needs a verified address.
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

/** Confirms the address of `email` with the token of its verification email. */
async function verifyEmail(email: string): Promise<void> {
  if (!smtp) return;
  await expect.poll(() => smtp!.messages.filter((message) => message.includes(email)).length).toBeGreaterThan(0);
  const token = smtp.messages.filter((message) => message.includes(email)).at(-1)?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error('The verification email did not contain its one-time token.');
  await admin.verifyEmail({ token });
}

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
  itemId: 'v13-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

const provider: Server = createServer((request, response) => {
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
    response.write(`data: ${JSON.stringify({ id: 'v13', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"v13","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function browserSubscription(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

async function getJson<T>(path: string, jar: Jar): Promise<T> {
  const response = await fetchWith(jar)(`${environment!.baseUrl}${path}`);
  expect(response.status).toBe(200);
  return await response.json() as T;
}
const status = async (path: string, jar: Jar) => (await fetchWith(jar)(`${environment!.baseUrl}${path}`)).status;
const command = (name: string, body: object, jar: Jar) => fetchWith(jar)(`${environment!.baseUrl}/api/commands/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function start(options: Partial<TestEnvironmentOptions> = {}): Promise<void> {
  now = new Date(DAY0);
  learners.length = 0;
  adminJar = { cookie: '' };
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, ...options });
  admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
  if (smtp) {
    await verifyEmail(ADMIN_EMAIL);
    await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
  }
  await admin.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
    await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
}

/** A learner with a project whose four targets were learned at DAY0, telemetry off, reminders on the given channel at 09:00 UTC. */
async function enrol(email: string, channel: 'email' | 'push' | null): Promise<Learner> {
  const account = await admin.createAccount({ email, password: PASSWORD, birthYear: 1995 });
  if (channel === 'email') await verifyEmail(email);
  const jar: Jar = { cookie: '' };
  const client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(jar) });
  await client.login({ identifier: email, password: PASSWORD });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false } });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: `Join ${email}`, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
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
  }, { timeout: 180_000 }).toBe(true);
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const learner: Learner = { email, jar, client, accountId: account.accountId, projectId };
  // The learner already passed each target at level 1: the study exercise is the level-2 recall item.
  for (const targetId of TARGET_IDS) {
    await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
    await answer(learner, await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId }));
  }
  if (channel === 'push') expect((await command('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: browserSubscription(`${push!.origin}/push/${account.accountId}`) }, jar)).status).toBe(200);
  if (channel) expect((await command('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel, localTime: '09:00', timeZone: 'UTC' }, jar)).status).toBe(200);
  learners.push(learner);
  return learner;
}

async function answer(learner: Learner, exerciseId: string, wait: 'evaluated' | 'submitted' = 'evaluated'): Promise<void> {
  const { client, projectId } = learner;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  if (wait === 'evaluated') await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

/** Answers every exercise of a review session, then moves to the next trial until the review is completed. */
async function finishReview(learner: Learner, sessionId: string): Promise<void> {
  const done: string[] = [];
  for (let round = 0; round < TARGET_IDS.length; round += 1) {
    let exerciseId = undefined as string | undefined;
    // `next_review` either administers the next trial or completes the review in the same command: wait for one or the other.
    await expect.poll(async () => {
      const snapshot = await learner.client.getProject(learner.projectId);
      if (snapshot.review?.sessionId === sessionId && snapshot.review.status === 'completed') return 'completed';
      exerciseId = (snapshot.exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer' && !done.includes(entry.exerciseId))?.exerciseId;
      return exerciseId ? 'open' : 'waiting';
    }, { timeout: 120_000 }).not.toBe('waiting');
    if (!exerciseId) return;
    await answer(learner, exerciseId);
    done.push(exerciseId);
    const review = (await learner.client.getProject(learner.projectId)).review;
    if (!review) return;
    await learner.client.nextReview(learner.projectId, { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version });
  }
}

async function signIn(learner: Learner): Promise<void> {
  learner.jar.cookie = '';
  learner.client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(learner.jar) });
  await learner.client.login({ identifier: learner.email, password: PASSWORD });
}

async function travelTo(instant: Date, skip: readonly Learner[] = []): Promise<void> {
  now = instant;
  await environment!.restart();
  adminJar.cookie = '';
  admin = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(adminJar) });
  await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
  for (const learner of learners) if (!skip.includes(learner)) await signIn(learner);
}

/** A ZIP read with nothing but the format (F22). */
function readZip(archive: Buffer): Map<string, Buffer> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, Buffer>();
  const count = archive.readUInt16LE(end + 10);
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < count; index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const extraLength = archive.readUInt16LE(offset + 30);
    const commentLength = archive.readUInt16LE(offset + 32);
    const localOffset = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = localOffset + 30 + archive.readUInt16LE(localOffset + 26) + archive.readUInt16LE(localOffset + 28);
    const data = archive.subarray(start, start + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(data) : inflateRawSync(data));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

async function exportOf(learner: Learner): Promise<{ category: (id: string) => Category; all: string }> {
  await learner.client.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await learner.client.getDataExport())?.status, { timeout: 120_000 }).toBe('completed');
  const response = await fetchWith(learner.jar)(`${environment!.baseUrl}${(await learner.client.getDataExport())!.downloadUrl!}`);
  expect(response.status).toBe(200);
  const entries = readZip(Buffer.from(await response.arrayBuffer()));
  const data = [...entries].filter(([name]) => name.startsWith('data/')).map(([, buffer]) => buffer.toString('utf8')).join('\n');
  return { category: (id) => JSON.parse(entries.get(`data/${id}.json`)!.toString('utf8')) as Category, all: data };
}

const historySeq = async (learner: Learner) => {
  const page = await learner.client.getProjectEventHistory(learner.projectId, undefined, 1);
  return Math.max(0, ...(page.events as unknown as { seq: number }[]).map(({ seq }) => seq));
};

describe('V13 acceptance: storia delle review esportata, persistente oltre i log tecnici, cancellata con l’account o con erase', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    providerUrl = `http://127.0.0.1:${(provider.address() as { port: number }).port}/v1`;
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
    await push?.close();
    push = undefined;
    await smtp?.close();
    smtp = undefined;
  }, 60_000);

  afterAll(async () => {
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  });

  it('export completo della storia di review; oltre 90 giorni letture ed export restano; telemetria spenta non toglie fatti locali', async () => {
    smtp = await createSmtpCapture();
    await start({ smtp: { url: smtp.url, from: 'no-reply@example.test' } });
    const ada = await enrol('v13-ada@example.test', 'email');
    await ada.client.saveReturnPlan({ commandId: newCommandId(), text: RETURN_PLAN });
    await ada.client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    await ada.client.setReviewDuration({ commandId: newCommandId(), minutes: 15 });

    // A significant pause, then the return: a reentry event and a plan with due reviews; a quick session and «Ripassa ancora».
    // (Five days: one correct recall at DAY0 is first due after 4.78 days with the FSRS-7 policy, see decisions/V13.md.)
    await travelTo(new Date(DAY0 + 5 * DAY));
    const plan = await ada.client.getReviewPlan();
    expect(plan.reentry).not.toBeNull();
    const quick = await ada.client.startQuickReview(ada.projectId, { commandId: newCommandId() });
    expect(quick.outcome).toBe('started');
    if (quick.outcome !== 'started') throw new Error('No quick review.');
    await finishReview(ada, quick.refs.sessionId!);
    const more = await ada.client.continueReview(ada.projectId, { commandId: newCommandId(), reviewSessionId: quick.refs.sessionId! });
    // IPOTESI: con quattro target scaduti, dopo la sessione lampo resta materia per «Ripassa ancora».
    expect(more.outcome).toBe('started');
    if (more.outcome !== 'started') throw new Error('No continuation.');
    await finishReview(ada, more.refs.sessionId!);
    const seqAtExport = await historySeq(ada);
    const memoryAtExport = await getJson<{ memory: unknown[] }>(`/api/projects/${ada.projectId}/memory?atSeq=${seqAtExport}`, ada.jar);

    const before = await exportOf(ada);
    // Plan versions: the duration changes and the new day each made one.
    const plans = before.category('review_plans').records as { planId: string; version: number; planDay: string; budgetSeconds: number }[];
    expect(new Set(plans.map(({ version }) => version)).size).toBeGreaterThan(1);
    expect(plans.some(({ planDay, version }) => planDay === plan.planDay && version === plan.version)).toBe(true);
    expect(before.category('review_reentries').records.map(({ eventId }) => eventId)).toContain(plan.reentry!.eventId);
    expect(before.category('study_activity').records.length).toBeGreaterThan(0);
    const snapshots = before.category('memory_snapshots').records as { targetId: string; policy: { schedulerPolicyVersion: string } }[];
    expect(new Set(snapshots.map(({ targetId }) => targetId))).toEqual(new Set(TARGET_IDS));
    expect(before.category('return_plan').records).toEqual([expect.objectContaining({ decision: 'saved', text: RETURN_PLAN })]);
    expect(before.category('preferences').records).toEqual([expect.objectContaining({ reviewDurationMinutes: 15, reminders: expect.objectContaining({ enabled: true, channel: 'email', localTime: '09:00' }) })]);
    // The quick session and the continuation, as choices recorded with their reviews.
    for (const [receipt, mode] of [[quick, 'quick'], [more, 'voluntary']] as const) {
      for (const reviewId of receipt.reviewIds) {
        // IPOTESI: la scelta è esportata con il `reviewId` e il `mode` della sessione.
        expect(before.all).toMatch(new RegExp(`"reviewId":"${reviewId}"[^}]*"mode":"${mode}"|"mode":"${mode}"[^}]*"reviewId":"${reviewId}"`));
      }
    }
    // The referenced policy, complete with its weights.
    const policyVersion = snapshots[0]!.policy.schedulerPolicyVersion;
    // IPOTESI: le policy referenziate sono esportate per versione con la configurazione completa.
    expect(before.all).toMatch(new RegExp(`"schedulerPolicyVersion":"${policyVersion}"[\\s\\S]*"configuration":\\{[\\s\\S]*"weights":\\[`));

    // Telemetry off at every level, and a removal request: the local pedagogical facts are recorded and stay.
    const removal = await command('request_telemetry_deletion', { commandId: newCommandId() }, ada.jar);
    expect(removal.status).toBe(202);

    // Past 90 days and the retention of technical logs: authorized reads and export keep what memory, history and adherence need.
    await travelTo(new Date(DAY0 + 100 * DAY));
    await environment!.runCli(['retention', 'apply']);
    expect(await getJson<{ memory: unknown[] }>(`/api/projects/${ada.projectId}/memory?atSeq=${seqAtExport}`, ada.jar)).toEqual(memoryAtExport);
    expect((await ada.client.getReturnPlan()).returnPlan?.text).toBe(RETURN_PLAN);
    const after = await exportOf(ada);
    for (const id of PERSISTENT) {
      const earlier = before.category(id).records.map((record) => JSON.stringify(record));
      const later = new Set(after.category(id).records.map((record) => JSON.stringify(record)));
      for (const record of earlier) expect(later.has(record), id).toBe(true);
    }
    const laterPlans = new Set((after.category('review_plans').records as { planId: string; version: number }[]).map(({ planId, version }) => `${planId}:${version}`));
    for (const { planId, version } of plans) expect(laterPlans.has(`${planId}:${version}`)).toBe(true);
    for (const reviewId of [...quick.reviewIds, ...more.reviewIds]) expect(after.all).toContain(reviewId);
    // The adherence denominators: the days with effective study are still there.
    expect(after.category('study_activity').records.length).toBe(before.category('study_activity').records.length);
  }, 1_800_000);

  it('cancellazione dell’account: ricalcoli, valutazioni e promemoria pendenti invalidati; nessun risultato tardivo ricrea memoria, piani, preferenze o recapiti', async () => {
    const keys = vapidKeys();
    const deliveries: string[] = [];
    const refused = new Set<string>();
    const origin = await createTestHttpsOrigin({ 'push.example.test': '93.184.216.34' }, (request, response) => {
      request.resume();
      request.on('end', () => { const path = request.url ?? ''; deliveries.push(path); response.writeHead(refused.has(path) ? 503 : 201).end(); });
    });
    push = { origin: 'https://push.example.test', deliveries, refused, close: origin.close };
    await start({ egress: origin.egress, push: { ...keys, subject: 'mailto:ops@example.test', endpointOrigins: [push.origin] } });
    const cara = await enrol('v13-cara@example.test', 'push');
    await cara.client.saveReturnPlan({ commandId: newCommandId(), text: RETURN_PLAN });
    const caraPath = `/push/${cara.accountId}`;
    // A control: the administrator opts in to push reminders too (nothing is ever due for them), so every reminder pass leaves the
    // administrator's check, the signal that the queue's next job has run.
    expect((await command('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: browserSubscription(`${push!.origin}/push/admin`) }, adminJar)).status).toBe(200);
    expect((await command('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'UTC' }, adminJar)).status).toBe(200);

    // Pending work when the deletion arrives: an evaluation queued with the worker stopped, a reminder whose sending was refused.
    refused.add(caraPath);
    // Five days and two hours: 09:00 UTC of the first day the recalls learned at DAY0 are due (4.78 days with FSRS-7).
    await travelTo(new Date(DAY0 + 5 * DAY + 2 * HOUR));
    // IPOTESI (corretta, decisions/V13.md): il primo giorno con review in scadenza il promemoria delle 09:00 parte (e viene rifiutato).
    await expect.poll(() => deliveries.filter((path) => path === caraPath).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const refusedAttempts = deliveries.filter((path) => path === caraPath).length;
    await environment!.stopWorkersGracefully();
    const pending = await administeredExerciseId(cara.client, cara.projectId, { commandId: newCommandId(), targetId: 't1' });
    await answer(cara, pending, 'submitted');
    const deletion = await command('request_account_deletion', { commandId: newCommandId(), password: PASSWORD, confirm: true, immediate: true }, cara.jar);
    expect(deletion.status).toBe(202);
    refused.delete(caraPath);
    await environment!.startWorker();
    await expect.poll(async () => (JSON.parse(await environment!.runCli(['deletion-log', '--json'])) as { kind: string }[]).some(({ kind }) => kind === 'account_deletion_completed'), { timeout: 60_000 }).toBe(true);
    // Retried sendings and reminder passes reach nobody, also on the next days.
    await travelTo(new Date(DAY0 + 6 * DAY + 2 * HOUR), [cara]);
    await expect.poll(async () => (await getJson<{ delivery: { lastCheckedAt: string | null } }>('/api/account/reminder-preferences', adminJar)).delivery.lastCheckedAt, { timeout: 60_000 })
      .toBe(now.toISOString());
    expect(deliveries.filter((path) => path === caraPath).length).toBe(refusedAttempts);

    // Nothing was recreated: a new account with the same address starts empty.
    const again = await admin.createAccount({ email: cara.email, password: PASSWORD, birthYear: 1995 });
    expect(again.accountId).not.toBe(cara.accountId);
    const fresh: Learner = { email: cara.email, jar: { cookie: '' }, client: undefined as unknown as MentatClient, accountId: again.accountId, projectId: cara.projectId };
    await signIn(fresh);
    expect((await fresh.client.getReviewPlan()).projects).toEqual([]);
    expect((await fresh.client.getReturnPlan()).returnPlan).toBeNull();
    // IPOTESI: un account nuovo ha i promemoria spenti e nessun canale.
    expect(await getJson<{ enabled: boolean; channel: string | null }>('/api/account/reminder-preferences', fresh.jar)).toMatchObject({ enabled: false, channel: null });
    expect(await status(`/api/projects/${cara.projectId}/memory?atSeq=0`, fresh.jar)).toBe(404);
    const exported = await exportOf(fresh);
    // The new account's own read above made its first plan of the day: empty, at version 1, with nothing of Cara's.
    const freshPlans = exported.category('review_plans').records;
    expect(freshPlans.length).toBeLessThanOrEqual(1);
    for (const freshPlan of freshPlans) expect(freshPlan).toMatchObject({ version: 1, need: [], reviews: [], reentryId: null });
    for (const id of ['review_reentries', 'review_budgets', 'memory_snapshots', 'study_activity', 'return_plan']) expect(exported.category(id).records, id).toEqual([]);
    expect(exported.category('preferences').records).toEqual([expect.objectContaining({ pushSubscribed: false })]);
    expect(exported.all).not.toContain(cara.accountId);
    expect(exported.all).not.toContain(pending);
  }, 1_800_000);

  it('erase del progetto e del piano dalla CLI di Fondamenta; nessun altro learner né l’amministratore leggono piani, scadenze o esiti', async () => {
    await start();
    const bruno = await enrol('v13-bruno@example.test', null);
    const dora = await enrol('v13-dora@example.test', null);
    await bruno.client.saveReturnPlan({ commandId: newCommandId(), text: RETURN_PLAN });
    await travelTo(new Date(DAY0 + 5 * DAY));
    expect((await bruno.client.getReviewPlan()).projects.map(({ projectId }) => projectId)).toContain(bruno.projectId);

    // Another learner and the administrator: no plan, due date or outcome of Bruno.
    for (const path of [`/api/projects/${bruno.projectId}/memory?atSeq=0`, `/api/projects/${bruno.projectId}`, `/api/projects/${bruno.projectId}/events/history?limit=10`]) {
      expect(await status(path, dora.jar), path).toBe(404);
      expect(await status(path, adminJar), path).toBe(404);
    }
    for (const reader of [dora.client, admin]) expect(JSON.stringify(await reader.getReviewPlan())).not.toContain(bruno.projectId);
    const adminView = JSON.stringify(await admin.listAccounts());
    expect(adminView).not.toContain(bruno.projectId);
    expect(adminView).not.toMatch(/dueAt|stability|outcome|planDay/);

    // `mentat erase --project`: the project's review data go; Dora's are untouched.
    const doraSeq = await historySeq(dora);
    const doraMemory = await getJson<unknown>(`/api/projects/${dora.projectId}/memory?atSeq=${doraSeq}`, dora.jar);
    expect(await environment!.runCli(['erase', '--project', bruno.projectId])).toMatch(/erased/);
    expect(await status(`/api/projects/${bruno.projectId}/memory?atSeq=0`, bruno.jar)).toBe(404);
    await travelTo(new Date(DAY0 + 6 * DAY));
    expect((await bruno.client.getReviewPlan()).projects.map(({ projectId }) => projectId)).not.toContain(bruno.projectId);
    const afterErase = await exportOf(bruno);
    for (const id of ['memory_snapshots', 'study_activity', 'review_reentries']) expect(JSON.stringify(afterErase.category(id).records), id).not.toContain(bruno.projectId);
    expect(JSON.stringify(afterErase.category('review_plans').records)).not.toContain(bruno.projectId);
    expect(await getJson<unknown>(`/api/projects/${dora.projectId}/memory?atSeq=${doraSeq}`, dora.jar)).toEqual(doraMemory);
    // `mentat erase --return-plan`: the «se… allora» plan goes, the rest of Bruno's account stays.
    expect(await environment!.runCli(['erase', '--return-plan', bruno.accountId])).toMatch(/erased/i);
    expect((await bruno.client.getReturnPlan()).returnPlan).toBeNull();
    expect((await exportOf(bruno)).category('return_plan').records.filter((record) => record.decision === 'saved')).toEqual([]);
  }, 1_800_000);
});

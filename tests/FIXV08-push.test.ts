// FIXV08: push deliveries go through the single egress path, with email and push both available. Real Postgres, web and worker; the
// provider, the SMTP server and the push service are controlled local servers at the system boundary, the push service reached only
// through the test-mode boundary of `@mentat/egress` (scripted DNS, a route from a public address to a local TLS origin).
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer, type Server as TcpServer } from 'node:net';
import { afterAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, seedStudyPass, vapidKeys, type TestEnvironment, type TestHttpsOrigin } from '../packages/testing/src/index';
import { processReviewReminder } from '../apps/worker/src/review-reminders';

const ADMIN_EMAIL = 'fixv08-admin@example.test';
const LEARNER_EMAIL = 'fixv08-learner@example.test';
const USERNAME = 'fixv08learner';
const PASSWORD = 'a-long-fixv08-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST_DAY = Date.parse('2026-02-02T00:00:00.000Z');
const PUBLIC_ADDRESS = '93.184.216.34';
const DEVICE = 'https://push.example.test/push/device';
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();
const LIMITS = { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 };

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Preferences = { enabled: boolean; channel: string | null; availableChannels: string[]; push: { permission: string; subscribed: boolean }; delivery: { lastCheckedAt: string | null } };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let cookie = '';
let adminCookie = '';
let provider: Server | undefined;
let providerUrl = '';
let pushOrigin: TestHttpsOrigin | undefined;
let internalService: TcpServer | undefined;
let internalPort = 0;
let database: DatabaseConnection | undefined;
let accountId = '';
let pushEnvironment: NodeJS.ProcessEnv = { ...process.env };
const vapid = vapidKeys();
// A browser's subscription key (P-256, like the instance's): only its public half is sent.
const browserKey = vapidKeys();
const browserAuth = randomBytes(16).toString('base64url');

/** Push service at the system boundary: answers every delivery with `status`; records the host each request was addressed to. */
const push = { status: 201, requests: [] as { host: string; path: string }[] };
/** An internal HTTPS service: it only counts the connections it receives. */
let internalConnections = 0;
const smtpMessages: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const subscription = (endpoint: string) => ({ endpoint, keys: { p256dh: browserKey.publicKey, auth: browserAuth } });

const recallItem = {
  itemId: 'fixv08-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

// Answers are chosen by the configured model (one model per role).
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
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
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

/** SMTP at the system boundary: accepts every message. */
const smtpServer = createTcpServer((socket) => {
  let buffer = '';
  let receiving = false;
  socket.write('220 mentat-test ESMTP\r\n');
  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    while (true) {
      if (receiving) {
        const end = buffer.indexOf('\r\n.\r\n');
        if (end < 0) return;
        smtpMessages.push(buffer.slice(0, end).replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/gi, (_m, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))));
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

async function listen(server: Server | TcpServer): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('A controlled server did not bind.');
  return address.port;
}

async function signIn(identifier: string): Promise<void> {
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier, password: PASSWORD });
}

async function travelTo(instant: Date): Promise<void> {
  now = instant;
  await environment!.restart();
  await signIn(ADMIN_EMAIL);
  adminCookie = cookie;
  await signIn(USERNAME);
}

async function getJson<T>(path: string, as = cookie): Promise<T> {
  const response = await fetch(`${environment!.baseUrl}${path}`, { headers: { cookie: as } });
  expect(response.status).toBe(200);
  return await response.json() as T;
}

async function learnerCommand(command: string, body: object): Promise<Response> {
  return fetch(`${environment!.baseUrl}/api/commands/${command}`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });
}

async function verifyLatest(): Promise<void> {
  await expect.poll(() => smtpMessages.length).toBeGreaterThan(0);
  const token = smtpMessages.at(-1)?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
  if (!token) throw new Error('The verification email did not contain its one-time token.');
  await client.verifyEmail({ token });
  smtpMessages.length = 0;
}

/** A right L2 recall on the target: its L1 pass is seeded, so the study exercise the code chooses is the recall. */
async function answer(projectId: string, targetId: string): Promise<void> {
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

const deliveries = async () => (await database!.pool.query<{ status: string; channel: string }>(
  'SELECT status, channel FROM reminder_deliveries WHERE account_id = $1 ORDER BY scheduled_at', [accountId],
)).rows.map(({ status, channel }) => `${channel}:${status}`);
const checked = async () => expect.poll(async () => (await getJson<Preferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 60_000 }).toBe(now.toISOString());
const onDevice = () => push.requests.filter(({ host }) => host === 'push.example.test').length;

describe('FIXV08: push through the egress checks, one channel among two, a refusal per day, a claim only with a slot', () => {
  // The scenario is one learner across several days; each step below builds on the previous one. Polling needs a test, so the
  // preparation is the first step.
  it('prepares a learner with a verified email, due reviews, and both email and push configured', async () => {
    provider = providerServer;
    providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    const smtpPort = await listen(smtpServer);
    internalService = createTcpServer((socket) => { internalConnections += 1; socket.destroy(); });
    internalPort = await listen(internalService);
    pushOrigin = await createTestHttpsOrigin({ 'push.example.test': PUBLIC_ADDRESS, 'internal.example.test': '10.0.0.7' }, (request, response) => {
      request.resume();
      request.on('end', () => {
        push.requests.push({ host: String(request.headers.host ?? ''), path: request.url ?? '' });
        response.writeHead(push.status).end();
      });
    });
    const pushOptions = { ...vapid, subject: 'mailto:operator@example.test', endpointOrigins: [] };
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now },
      smtp: { url: `smtp://127.0.0.1:${smtpPort}`, from: 'no-reply@example.test' },
      push: pushOptions,
      egress: pushOrigin.egress,
    });
    pushEnvironment = {
      ...process.env,
      MENTAT_SMTP_URL: `smtp://127.0.0.1:${smtpPort}`, MENTAT_SMTP_FROM: 'no-reply@example.test',
      MENTAT_PUSH_VAPID_PUBLIC_KEY: vapid.publicKey, MENTAT_PUSH_VAPID_PRIVATE_KEY: vapid.privateKey, MENTAT_PUSH_SUBJECT: pushOptions.subject,
      MENTAT_PUSH_ENDPOINT_ORIGINS: '',
    };
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    await verifyLatest();
    await signIn(ADMIN_EMAIL);
    adminCookie = cookie;
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    await client.createAccount({ email: LEARNER_EMAIL, username: USERNAME, password: PASSWORD, birthYear: 1995 });
    await verifyLatest();
    accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [LEARNER_EMAIL])).rows[0]!.id;
    await signIn(USERNAME);
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Join SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparations: AcceptedReceipt[] = [];
    for (const targetId of TARGET_IDS) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 90_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    smtpMessages.length = 0;
  }, 900_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    await pushOrigin?.close();
    for (const server of [provider, smtpServer, internalService]) {
      if (server?.listening) {
        const closed = once(server, 'close');
        server.close();
        await closed;
      }
    }
  }, 60_000);

  it('refuses at registration an endpoint on an internal address, a non-443 port or a name resolving inside', async () => {
    for (const endpoint of [`https://127.0.0.1:${internalPort}/push/x`, 'https://10.0.0.5/push/x', 'https://internal.example.test/push/x', 'https://push.example.test:8443/push/x']) {
      const response = await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: subscription(endpoint) });
      expect({ endpoint, status: response.status }).toEqual({ endpoint, status: 400 });
    }
    expect(await getJson<Preferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['email'], push: { subscribed: false } });
    expect(internalConnections).toBe(0);
  });

  it('keeps only a fingerprint of a subscription in the command log, and a retry still replays', async () => {
    const command = { commandId: newCommandId(), permission: 'granted', subscription: subscription(DEVICE) };
    expect((await learnerCommand('set_push_subscription', command)).status).toBe(200);
    expect((await learnerCommand('set_push_subscription', command)).status).toBe(200);
    expect((await learnerCommand('set_push_subscription', { ...command, subscription: subscription(`${DEVICE}-other`) })).status).toBe(409);
    const logged = (await database!.pool.query<{ payload: string }>(
      "SELECT payload::text AS payload FROM learner_commands WHERE account_id = $1 AND command_type = 'set_push_subscription'", [accountId],
    )).rows.map(({ payload }) => payload).join('\n');
    expect(logged).not.toContain('push.example.test');
    expect(logged).not.toContain(browserKey.publicKey);
    expect(logged).not.toContain(browserAuth);
    expect(await getJson<Preferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['email', 'push'], push: { subscribed: true } });
  });

  it('rewrites a command stored in clear before migration 0052, and its retry still replays', async () => {
    // FIX2V08: a command as V08 stored it (here written over a new one), then the rewrite of migration 0052 as it runs on such rows.
    const command = { commandId: newCommandId(), permission: 'granted', subscription: subscription(DEVICE) };
    expect((await learnerCommand('set_push_subscription', command)).status).toBe(200);
    const stored = async () => (await database!.pool.query<{ payload: string }>(
      'SELECT payload::text AS payload FROM learner_commands WHERE account_id = $1 AND command_id = $2', [accountId, command.commandId],
    )).rows[0]?.payload ?? '';
    await database!.pool.query(
      'UPDATE learner_commands SET payload = $3::jsonb WHERE account_id = $1 AND command_id = $2',
      [accountId, command.commandId, JSON.stringify({ permission: command.permission, subscription: command.subscription })],
    );
    expect(await stored()).toContain('push.example.test');
    // In clear, the retry no longer matches the fingerprint the web computes: this is what the rewrite has to repair.
    expect((await learnerCommand('set_push_subscription', command)).status).toBe(409);
    const migration = await readFile(new URL('../packages/db/migrations/0052_FIXV08_push_refusals_and_fingerprints.sql', import.meta.url), 'utf8');
    const rewrite = migration.slice(migration.indexOf('UPDATE learner_commands'));
    await database!.pool.query(rewrite);
    const rewritten = await stored();
    expect(rewritten).not.toContain('push.example.test');
    expect(rewritten).not.toContain(browserKey.publicKey);
    expect(rewritten).not.toContain(browserAuth);
    expect((await learnerCommand('set_push_subscription', command)).status).toBe(200);
    expect((await learnerCommand('set_push_subscription', { ...command, subscription: subscription(`${DEVICE}-other`) })).status).toBe(409);
    expect((await learnerCommand('set_push_subscription', { ...command, subscription: null, permission: 'default' })).status).toBe(409);
  });

  it('with email and push both available, delivers only on the chosen push channel, through the egress checks', async () => {
    expect((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'UTC' })).status).toBe(200);
    await travelTo(new Date(FIRST_DAY + 9 * HOUR + 5 * 60_000));
    await expect.poll(deliveries, { timeout: 60_000 }).toEqual(['push:sent']);
    expect(onDevice()).toBe(1);
    expect(smtpMessages).toEqual([]);
    // Later the same day: still one reminder, on push only.
    await travelTo(new Date(now.getTime() + 30 * 60_000));
    await checked();
    expect(await deliveries()).toEqual(['push:sent']);
    expect(smtpMessages).toEqual([]);
  }, 300_000);

  it('never contacts an internal endpoint stored before the checks: certain failure, subscription removed, no email instead', async () => {
    await database!.pool.query('UPDATE learner_push_subscriptions SET endpoint = $2 WHERE account_id = $1', [accountId, `https://127.0.0.1:${internalPort}/push/old`]);
    await travelTo(new Date(FIRST_DAY + DAY + 9 * HOUR + 5 * 60_000));
    await expect.poll(deliveries, { timeout: 60_000 }).toEqual(['push:sent', 'push:failed']);
    expect(internalConnections).toBe(0);
    expect(await getJson<Preferences>('/api/account/reminder-preferences')).toMatchObject({ enabled: true, channel: 'push', availableChannels: ['email'], push: { subscribed: false } });
    expect(smtpMessages).toEqual([]);
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: subscription(DEVICE) })).status).toBe(200);
  }, 300_000);

  it('a permanent refusal of the push service spends the day instead of a retry every few minutes, and Diagnostica says why', async () => {
    push.status = 401;
    const before = onDevice();
    await travelTo(new Date(FIRST_DAY + 2 * DAY + 9 * HOUR + 5 * 60_000));
    await expect.poll(onDevice, { timeout: 60_000 }).toBe(before + 1);
    await travelTo(new Date(now.getTime() + 20 * 60_000));
    await checked();
    await travelTo(new Date(now.getTime() + 20 * 60_000));
    await checked();
    expect(onDevice()).toBe(before + 1);
    const diagnostics = await getJson<{ reminders: { push: { available: boolean; reason: string | null } } }>('/api/admin/diagnostics', adminCookie);
    expect(diagnostics.reminders.push.reason).toContain('HTTP_401');
    expect(await getJson<Preferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['email', 'push'], push: { subscribed: true } });
    expect(smtpMessages).toEqual([]);
    push.status = 201;
  }, 300_000);

  it('claims a reminder only once it holds a worker slot: nothing is spent when the slot never comes or the learner turns it off meanwhile', async () => {
    // The worker's clock stays before the hour; the evaluations below run at 09:30 of the same day.
    await travelTo(new Date(FIRST_DAY + 3 * DAY + 8 * HOUR));
    const at = new Date(FIRST_DAY + 3 * DAY + 9 * HOUR + 30 * 60_000);
    const rows = async () => (await database!.pool.query<{ count: string }>(
      'SELECT count(*) AS count FROM reminder_deliveries WHERE account_id = $1 AND scheduled_at = $2', [accountId, at],
    )).rows[0]!.count;
    const stopping = processReviewReminder(database!, () => at, accountId, LIMITS, async () => { throw new Error('The worker is stopping.'); }, pushEnvironment);
    await expect(stopping).rejects.toThrow('The worker is stopping.');
    expect(await rows()).toBe('0');

    const before = onDevice();
    await processReviewReminder(database!, () => at, accountId, LIMITS, async (delivery) => {
      expect((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: false, channel: 'push', localTime: '09:00', timeZone: 'UTC' })).status).toBe(200);
      await delivery();
    }, pushEnvironment);
    expect(await rows()).toBe('0');
    expect(onDevice()).toBe(before);
    expect((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'UTC' })).status).toBe(200);
  }, 300_000);

  it('a refused delivery waits before trying again, a subscription the push service then reports gone disables push, and email never takes its place', async () => {
    // A temporary refusal is a certain failure that frees the day; a minute later the failure is too recent: no new attempt.
    push.status = 503;
    const before = onDevice();
    await travelTo(new Date(FIRST_DAY + 4 * DAY + 9 * HOUR + 5 * 60_000));
    await expect.poll(onDevice, { timeout: 60_000 }).toBe(before + 1);
    await expect.poll(async () => (await deliveries()).at(-1), { timeout: 60_000 }).toBe('push:failed');
    await travelTo(new Date(now.getTime() + 60_000));
    await checked();
    expect(onDevice()).toBe(before + 1);

    // Past the wait the push service is tried again and says the subscription is gone.
    push.status = 410;
    await travelTo(new Date(now.getTime() + 20 * 60_000));
    await expect.poll(onDevice, { timeout: 60_000 }).toBe(before + 2);
    await expect.poll(async () => (await getJson<Preferences>('/api/account/reminder-preferences')).push.subscribed, { timeout: 60_000 }).toBe(false);
    await travelTo(new Date(FIRST_DAY + 5 * DAY + 9 * HOUR + 5 * 60_000));
    await checked();
    expect(onDevice()).toBe(before + 2);
    expect(smtpMessages).toEqual([]);
    expect(await getJson<Preferences>('/api/account/reminder-preferences')).toMatchObject({ enabled: true, channel: 'push', availableChannels: ['email'] });
    expect(environment!.logs).not.toContain('/push/device');
    expect(environment!.logs).not.toContain(LEARNER_EMAIL);
  }, 300_000);
});

// Acceptance tests written BEFORE the implementation of V08. Assumed APIs (adapt and justify in decisions/V08.md):
// - Test environment option `push: { publicKey, privateKey, subject, endpointOrigins }` (VAPID keys of the instance and the push service
//   origins the worker may deliver to); without it push is not configured.
// - GET /api/push/configuration → { available, publicKey } (the VAPID application server key the browser subscribes with).
// - POST /api/commands/set_push_subscription { commandId, permission: 'default' | 'granted' | 'denied', subscription: { endpoint, keys:
//   { p256dh, auth } } | null } (learner command): records the browser permission and the learner's own subscription, or removes it.
// - GET /api/account/reminder-preferences gains push: { permission, subscribed }; availableChannels offers 'push' only when the instance
//   service exists and the learner has a subscription with permission granted.
// - GET /api/admin/diagnostics → reminders.push { available, reason }.
// - Push deliveries are Web Push (RFC 8030/8291/8292): an aes128gcm payload with a VAPID authorization, captured at the push service.
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, type TestEgressBoundary, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

const ADMIN_EMAIL = 'v08-admin@example.test';
const LEARNER_EMAIL = 'v08-learner@example.test';
const USERNAME = 'v08learner';
const PASSWORD = 'a-long-v08-password';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();

type StudyActivity = {
  lastStudyActivity: { activityId: string; kind: string; occurredAt: string; projectId: string; targetIds: string[] } | null;
  pause: { state: 'first_access' | 'no_pause' | 'significant_pause'; thresholdHours: number };
};
type ReminderPreferences = {
  enabled: boolean;
  channel: 'email' | 'push' | null;
  localTime: string | null;
  timeZone: string;
  availableChannels: ('email' | 'push')[];
  delivery: { lastCheckedAt: string | null; state: 'idle' | 'stopped_until_study'; unansweredCount: number };
};
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let cookie = '';
let provider: Server | undefined;
let providerUrl = '';
let smtp: { url: string; messages: string[]; close(): Promise<void> } | undefined;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const recallItem = {
  itemId: 'v08-recall',
  knowledgeTarget: 't1',
  targetRevision: '1',
  memoryMeasurement: 'recall',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'completion',
  prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
  estimatedDurationSeconds: 60,
  version: 1,
  status: 'draft',
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

// Answers are chosen by the configured model (one model per role), never by guessing from the prompt.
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
      // The exercise generator itself takes the final decision after the solver's feedback (apps/worker/src/exercise-preparation.ts).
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

// SMTP capture at the system boundary (same protocol subset as tests/accounts.test.ts).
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
  return {
    url: `smtp://127.0.0.1:${address.port}`,
    messages,
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}


const base64url = (bytes: Buffer): string => bytes.toString('base64url');

/** The instance's VAPID key pair (P-256), as an administrator would generate it. */
function vapidKeys(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: base64url(ecdh.getPublicKey()), privateKey: base64url(ecdh.getPrivateKey()) };
}

/** A browser's push subscription: its P-256 key and auth secret, kept by the test to read what the push service receives. */
function browserSubscription(endpoint: string) {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  return {
    subscription: { endpoint, keys: { p256dh: base64url(ecdh.getPublicKey()), auth: base64url(auth) } },
    /** RFC 8291 aes128gcm: what the browser would show. */
    decrypt(body: Buffer): string {
      const salt = body.subarray(0, 16);
      const idLength = body.readUInt8(20);
      const serverKey = body.subarray(21, 21 + idLength);
      const ciphertext = body.subarray(21 + idLength);
      const secret = ecdh.computeSecret(serverKey);
      const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), serverKey]);
      const ikm = Buffer.from(hkdfSync('sha256', secret, auth, keyInfo, 32));
      const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
      const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
      const decipher = createDecipheriv('aes-128-gcm', key, nonce);
      decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
      const padded = Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - 16)), decipher.final()]);
      return padded.subarray(0, padded.lastIndexOf(2)).toString('utf8');
    },
  };
}

type PushDelivery = { path: string; authorization: string; encoding: string; body: Buffer };

/**
 * Push service capture at the system boundary: it accepts every delivery like a browser vendor's service. It is an HTTPS origin reached
 * through the test-mode boundary of `@mentat/egress` (scripted DNS, a public address routed to it), like a real push service.
 */
interface PushCapture { readonly origin: string; readonly egress: TestEgressBoundary; readonly deliveries: PushDelivery[]; close(): Promise<void> }

async function createPushCapture(): Promise<PushCapture> {
  const deliveries: PushDelivery[] = [];
  const server = await createTestHttpsOrigin({ 'push.example.test': '93.184.216.34' }, (request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      deliveries.push({
        path: request.url ?? '',
        authorization: String(request.headers.authorization ?? ''),
        encoding: String(request.headers['content-encoding'] ?? ''),
        body: Buffer.concat(chunks),
      });
      response.writeHead(201).end();
    });
  });
  return { origin: 'https://push.example.test', egress: server.egress, deliveries, close: server.close };
}

type PushPreferences = ReminderPreferences & { push: { permission: 'default' | 'granted' | 'denied'; subscribed: boolean } };

let pushCapture: PushCapture | undefined;
let adminCookie = '';

describe('V08 acceptance: push reminders for a learner without a usable email', () => {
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

  /** The administrator bootstraps and configures the models, then creates a learner who signs in with the username only. */
  async function start(options: Partial<TestEnvironmentOptions>): Promise<void> {
    cookie = '';
    now = new Date('2026-01-02T03:04:05.000Z');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now }, ...options });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    if (smtp) {
      await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
      const token = smtp.messages[0]?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!token) throw new Error('The verification email did not contain its one-time token.');
      await client.verifyEmail({ token });
      await client.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
      smtp.messages.length = 0;
    }
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `${providerUrl}\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [
      ['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
    ] as const) {
      await client.configureModel({
        role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId, apiKeyCredentialId: null, parameters: {},
      });
    }
    await client.createAccount({ email: LEARNER_EMAIL, username: USERNAME, password: PASSWORD, birthYear: 1995 });
    if (smtp) {
      // With SMTP configured an unverified address cannot sign in (F/G): the learner confirms it from the captured email first.
      await expect.poll(() => smtp!.messages.length).toBeGreaterThan(0);
      const token = smtp.messages.at(-1)?.match(/[?&]token=([A-Za-z0-9_-]+)/)?.[1];
      if (!token) throw new Error('The learner verification email did not contain its one-time token.');
      await client.verifyEmail({ token });
    }
    adminCookie = cookie;
    await signInLearner();
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    smtp?.messages.splice(0);
  }

  async function signInLearner(): Promise<void> {
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    // The learner's address is never verified: the username is the only way in, and email is not a usable channel.
    await client.login({ identifier: USERNAME, password: PASSWORD });
  }

  async function travelTo(instant: Date): Promise<void> {
    now = instant;
    await environment!.restart();
    await signInLearner();
  }

  async function getJson<T>(path: string, as = cookie): Promise<T> {
    const response = await fetch(`${environment!.baseUrl}${path}`, { headers: { cookie: as } });
    expect(response.status).toBe(200);
    return await response.json() as T;
  }

  async function learnerCommand(command: string, body: object, as = cookie): Promise<Response> {
    return fetch(`${environment!.baseUrl}/api/commands/${command}`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: as }, body: JSON.stringify(body),
    });
  }

  async function approvedProject(): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Join SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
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
    return projectId;
  }

  async function answer(projectId: string, targetId: string): Promise<void> {
    const administered = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    const exerciseId = administered.refs.exerciseId!;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  }

  async function checkedAt(instant: Date): Promise<void> {
    await expect.poll(async () => (await getJson<PushPreferences>('/api/account/reminder-preferences')).delivery.lastCheckedAt, { timeout: 30_000 })
      .toBe(instant.toISOString());
  }

  it('delivers push reminders to a username learner only on the chosen channel, with the shared conditions, stop and resumption', async () => {
    const keys = vapidKeys();
    pushCapture = await createPushCapture();
    await start({ push: { ...keys, subject: 'mailto:operator@example.test', endpointOrigins: [pushCapture.origin] }, egress: pushCapture.egress });

    // The service exists, but the learner has no subscription yet: push is not offered, and nothing pretends it is.
    expect(await getJson('/api/push/configuration')).toEqual({ available: true, publicKey: keys.publicKey });
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({
      enabled: false, channel: null, availableChannels: [], push: { permission: 'default', subscribed: false },
    });
    const tooEarly = await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'Europe/Rome' });
    expect(tooEarly.status).toBe(409);

    // A refused permission is stated, and it never comes with a usable subscription.
    const browser = browserSubscription(`${pushCapture.origin}/push/v08-device`);
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'denied', subscription: null })).status).toBe(200);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: [], push: { permission: 'denied', subscribed: false } });
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'denied', subscription: browser.subscription })).status).toBe(400);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: [], push: { subscribed: false } });

    // Granted: the subscription is the learner's own; the email of the account (never verified) is not a channel.
    const subscribe = { commandId: newCommandId(), permission: 'granted', subscription: browser.subscription };
    const subscribed = await learnerCommand('set_push_subscription', subscribe);
    expect(subscribed.status).toBe(200);
    const retried = await learnerCommand('set_push_subscription', subscribe);
    expect(retried.status).toBe(200);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['push'], push: { permission: 'granted', subscribed: true } });
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences', adminCookie)).toMatchObject({ availableChannels: [], push: { subscribed: false } });
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'default', subscription: null }, adminCookie)).status).toBe(200);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['push'], push: { subscribed: true } });
    const emailChoice = await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'Europe/Rome' });
    expect(emailChoice.status).toBe(409);

    const projectId = await approvedProject();
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    const optIn = await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'Europe/Rome' });
    expect(optIn.status).toBeLessThan(300);
    expect(pushCapture.deliveries).toEqual([]);

    // A month later the reviews are due. 07:30 UTC is 08:30 in Rome: before the hour, nothing.
    const day = (n: number, hourUtc: number, minute = 0) => new Date(Date.parse('2026-02-02T00:00:00.000Z') + (n - 1) * DAY + hourUtc * HOUR + minute * 60_000);
    await travelTo(day(1, 7, 30));
    await checkedAt(now);
    expect(pushCapture.deliveries).toEqual([]);

    // Past 09:00 in Rome: one push, encrypted for the browser and signed with the instance key; no email anywhere.
    const activityBefore = await getJson<StudyActivity>('/api/account/study-activity');
    await travelTo(day(1, 8, 5));
    await expect.poll(() => pushCapture!.deliveries.length, { timeout: 30_000 }).toBe(1);
    const first = pushCapture.deliveries[0]!;
    expect(first.path).toBe('/push/v08-device');
    expect(first.encoding).toBe('aes128gcm');
    expect(first.authorization).toMatch(new RegExp(`^vapid t=[^,]+, k=${keys.publicKey}$`));
    const notification = JSON.parse(browser.decrypt(first.body)) as { title: string; body: string; url: string | null };
    expect(notification.title).toBe('Le tue review su Mentat');
    expect(notification.body).toMatch(/review/i);
    expect(`${notification.title} ${notification.body}`).not.toMatch(/\b\d+\s+(review|ripass|eserciz|arretrat)|streak|\bpunti\b|\bpunteggio\b/i);

    // Receiving the push and opening it are not study.
    if (notification.url) await fetch(notification.url, { headers: { cookie } });
    expect(await getJson<StudyActivity>('/api/account/study-activity')).toEqual(activityBefore);

    // Concurrent workers and a later check the same day: still one.
    await environment!.startWorker();
    await travelTo(day(1, 8, 15));
    await environment!.startWorker();
    await checkedAt(now);
    expect(pushCapture.deliveries).toHaveLength(1);

    // Two more unanswered days, then the reminders stop and only real study resumes them.
    await travelTo(day(2, 8, 5));
    await expect.poll(() => pushCapture!.deliveries.length, { timeout: 30_000 }).toBe(2);
    await travelTo(day(3, 8, 5));
    await expect.poll(() => pushCapture!.deliveries.length, { timeout: 30_000 }).toBe(3);
    await travelTo(day(4, 8, 5));
    await checkedAt(now);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ delivery: { state: 'stopped_until_study', unansweredCount: 3 } });
    expect(pushCapture.deliveries).toHaveLength(3);
    await travelTo(day(5, 7, 30));
    await answer(projectId, 't1');
    await travelTo(day(5, 8, 5));
    await expect.poll(() => pushCapture!.deliveries.length, { timeout: 30_000 }).toBe(4);

    // Removing the subscription disables the channel: nothing more is sent and no email is invented.
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'default', subscription: null })).status).toBe(200);
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: [], push: { subscribed: false } });
    await travelTo(day(6, 8, 5));
    await checkedAt(now);
    expect(pushCapture.deliveries).toHaveLength(4);
    expect(environment!.logs).not.toContain(USERNAME);
    expect(environment!.logs).not.toContain(LEARNER_EMAIL);
    expect(environment!.logs).not.toContain('/push/v08-device');
  }, 1_200_000);

  it('without a push service the app and email reminders work, push is never offered, and Diagnostica says why', async () => {
    smtp = await createSmtpCapture();
    await start({ smtp: { url: smtp.url, from: 'no-reply@example.test' } });

    expect(await getJson('/api/push/configuration')).toEqual({ available: false, publicKey: null });
    const browser = browserSubscription('https://push.example.test/v08-device');
    expect((await learnerCommand('set_push_subscription', { commandId: newCommandId(), permission: 'granted', subscription: browser.subscription })).status).toBe(409);
    // Push is never offered; the learner's verified address keeps the email channel, the only one.
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['email'], push: { subscribed: false } });
    const diagnostics = await getJson<{ reminders: { push: { available: boolean; reason: string | null } } }>('/api/admin/diagnostics', adminCookie);
    expect(diagnostics.reminders.push.available).toBe(false);
    expect(diagnostics.reminders.push.reason).toEqual(expect.any(String));

    // The administrator, with a verified email, keeps the email channel and only that one.
    cookie = adminCookie;
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    expect(await getJson<PushPreferences>('/api/account/reminder-preferences')).toMatchObject({ availableChannels: ['email'] });
    const projectId = await approvedProject();
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    expect((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'UTC' })).status).toBe(409);
    expect((await learnerCommand('set_reminder_preferences', { commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'UTC' })).status).toBeLessThan(300);
    now = new Date('2026-02-02T09:05:00.000Z');
    await environment!.restart();
    cookie = '';
    // The web server comes back on a new port after a restart.
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
    await expect.poll(() => smtp!.messages.length, { timeout: 30_000 }).toBe(1);
    expect(smtp.messages[0]).toMatch(/^To: .*v08-admin@example\.test/mi);
  }, 900_000);
});

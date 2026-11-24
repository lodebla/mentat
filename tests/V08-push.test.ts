// V08: how a push delivery ends when the push service refuses it. A refusal is a certain failure, tried again only after the configured
// wait; a subscription the service reports gone (404/410) is removed, so the push channel stops being offered and nothing falls back to
// email. Real Postgres, web and worker; the provider and the push service are controlled local servers at the system boundary, the
// push service reached through the test-mode boundary of `@mentat/egress` (scripted DNS, a public address routed to a local TLS origin).
import { createECDH, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, createTestHttpsOrigin, type TestEnvironment, type TestHttpsOrigin } from '../packages/testing/src/index';

const ADMIN_EMAIL = 'v08-push-admin@example.test';
const USERNAME = 'v08pushlearner';
const PASSWORD = 'a-long-v08-push-password';
const HOUR = 3_600_000;
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let client: MentatClient;
let cookie = '';
let provider: Server | undefined;
let providerUrl = '';
let pushService: TestHttpsOrigin | undefined;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const recallItem = {
  itemId: 'v08-push-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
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

/** Push service at the system boundary: it answers every delivery with `status` and counts the attempts. */
const push = { status: 201, attempts: 0 };

function keyPair(): { publicKey: string; privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: ecdh.getPublicKey().toString('base64url'), privateKey: ecdh.getPrivateKey().toString('base64url') };
}

describe('V08: refused push deliveries', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
    pushService = await createTestHttpsOrigin({ 'push.example.test': '93.184.216.34' }, (request, response) => {
      request.resume();
      request.on('end', () => {
        push.attempts += 1;
        response.writeHead(push.status).end();
      });
    });
  });

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    await pushService?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  });

  async function travelTo(instant: Date): Promise<void> {
    now = instant;
    await environment!.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: USERNAME, password: PASSWORD });
  }

  async function answer(projectId: string, targetId: string): Promise<void> {
    const administered = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    const exerciseId = administered.refs.exerciseId!;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  }

  it('waits before trying again after a refusal, and drops a subscription the push service reports gone without falling back to email', async () => {
    const origin = 'https://push.example.test';
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now },
      push: { ...keyPair(), subject: 'mailto:operator@example.test', endpointOrigins: [origin] },
      egress: pushService!.egress,
    });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    await client.createAccount({ email: 'v08-push-learner@example.test', username: USERNAME, password: PASSWORD, birthYear: 1995 });
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: USERNAME, password: PASSWORD });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const browserKey = createECDH('prime256v1');
    browserKey.generateKeys();
    await client.setPushSubscription({
      commandId: newCommandId(), permission: 'granted',
      subscription: { endpoint: `${origin}/push/device`, keys: { p256dh: browserKey.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } },
    });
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
    await answer(projectId, 't1');
    await answer(projectId, 't2');
    await client.setReminderPreferences({ commandId: newCommandId(), enabled: true, channel: 'push', localTime: '09:00', timeZone: 'UTC' });

    const database = createDatabase(environment.databaseUrl);
    // The claim and the check are written together: once the check is visible, so is every delivery it claimed.
    const deliveries = async () => (await database.pool.query<{ status: string }>('SELECT status FROM reminder_deliveries ORDER BY scheduled_at')).rows.map(({ status }) => status);
    const checked = async () => expect.poll(async () => (await client.getReminderPreferences()).delivery.lastCheckedAt, { timeout: 30_000 }).toBe(now.toISOString());
    try {
      // A month later, past the hour, the push service refuses the delivery: a certain failure that frees the day.
      push.status = 503;
      const day = Date.parse('2026-02-02T00:00:00.000Z');
      await travelTo(new Date(day + 9 * HOUR + 5 * 60_000));
      await expect.poll(deliveries, { timeout: 30_000 }).toEqual(['failed']);
      expect(push.attempts).toBe(1);
      // A minute later the failure is too recent: no new attempt.
      await travelTo(new Date(now.getTime() + 60_000));
      await checked();
      expect(await deliveries()).toEqual(['failed']);

      // Past the wait, the push service says the subscription is gone: it is removed, and push is no longer offered.
      push.status = 410;
      await travelTo(new Date(now.getTime() + 20 * 60_000));
      await expect.poll(deliveries, { timeout: 30_000 }).toEqual(['failed', 'failed']);
      expect(push.attempts).toBe(2);
      expect(await client.getReminderPreferences()).toMatchObject({ enabled: true, channel: 'push', availableChannels: [], push: { permission: 'granted', subscribed: false } });

      // Later checks send nothing anywhere: the learner chose push, and no email takes its place.
      await travelTo(new Date(now.getTime() + 60 * 60_000));
      await checked();
      expect(await deliveries()).toEqual(['failed', 'failed']);
      expect(push.attempts).toBe(2);
      expect(environment.logs).not.toContain('/push/device');
    } finally {
      await database.pool.end();
    }
  }, 900_000);
});

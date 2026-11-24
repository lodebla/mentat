// I16: the removal of the telemetry copies by pseudonym that the deletion of an account (F23) calls, and a remote deletion that the
// collector does not accept. Real web, worker and Postgres; the deletion of the account is reproduced in one transaction, as F23 will do
// it (`lockAccountContents`, `requestAccountTelemetryDeletion`, then the account row), since F23 does not exist yet. The telemetry
// tables are read only to observe what outlives the account.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, lockAccountContents, requestAccountTelemetryDeletion, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Account = { email: string; password: string; cookie: string; client: MentatClient; accountId: string };
type ContentRecord = { copyId: string; subject: string } & Record<string, unknown>;

const DAY = 86_400_000;
const START = Date.parse('2026-04-06T09:00:00.000Z');
const TUTOR_MODEL = 'i16-deletion-model';
const QUIET_MS = 4_000;
let nowMs = START;
let environment: TestEnvironment;
let database: DatabaseConnection;
let collectorOrigin = '';
/** Deletion requests are refused (503) while true; content and quality are always accepted. */
let refuseDeletions = false;
const deliveries: { path: string; body: string; status: number }[] = [];
const blank = () => ({ cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin: Account = { email: 'i16d-admin@example.test', password: 'a-long-i16d-admin-password', ...blank() };
const bruno: Account = { email: 'i16d-bruno@example.test', password: 'a-long-i16d-bruno-password', ...blank() };
const carla: Account = { email: 'i16d-carla@example.test', password: 'a-long-i16d-carla-password', ...blank() };

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'explain')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    const call = { name: 'explain', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Spiegare il procedimento', presentation: { message: 'Ecco come si procede.' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i16d', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    const path = request.url ?? '';
    const status = path.endsWith('/v1/deletions') && refuseDeletions ? 503 : 200;
    deliveries.push({ path, body: Buffer.concat(parts).toString('utf8'), status });
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const accepted = (): ContentRecord[] => deliveries.filter(({ path, status }) => path.endsWith('/v1/content') && status < 300)
  .flatMap(({ body }) => (JSON.parse(body) as { records: ContentRecord[] }).records);
const recordWith = (marker: string) => accepted().find((record) => JSON.stringify(record).includes(marker));
const deletionBodies = () => deliveries.filter(({ path }) => path.endsWith('/v1/deletions'));

function connect(account: Account): void {
  account.client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (account.cookie) headers.set('cookie', account.cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) account.cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

async function talk(account: Account, topic: string, text: string): Promise<void> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  const snapshot = await account.client.getProject(projectId);
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: version, text });
  await expect.poll(async () => (await account.client.getProject(projectId)).conversation?.entries.some((entry) => entry.author === 'tutor') ?? false, { timeout: 30_000 }).toBe(true);
  await expect.poll(() => recordWith(text)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
}

describe('I16 removal of the telemetry copies by pseudonym', () => {
  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    collectorOrigin = `http://127.0.0.1:${await listen(collector)}`;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, telemetryDestination: collectorOrigin,
      limits: { contentTelemetryIntervalSeconds: 1, qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
    });
    database = createDatabase(environment.databaseUrl, 2);
    connect(admin);
    await admin.client.bootstrap({ code: await createBootstrapCode(environment), email: admin.email, password: admin.password, birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await admin.client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    await admin.client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: true, content: true } });
    for (const learner of [bruno, carla]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.email, password: learner.password });
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      await learner.client.saveTelemetryPreferences({ account: { quality: true, content: true } });
    }
  }, 300_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('removes the copies of a deleted account and asks the collector by pseudonym only, also after the account is gone', async () => {
    await talk(bruno, 'Ultimo progetto di Bruno', 'Ultimo messaggio bruno_i16d_a1');
    await talk(carla, 'Progetto di Carla', 'Messaggio di carla_i16d_b2');
    // Every copy of the exchange is sent before the deletion: the request must name them all.
    await delay(QUIET_MS);
    const brunoSubject = recordWith('bruno_i16d_a1')!.subject;
    const carlaSubject = recordWith('carla_i16d_b2')!.subject;
    const brunoCopies = accepted().filter(({ subject }) => subject === brunoSubject).map(({ copyId }) => copyId).sort();

    // The deletion of the account, as F23 will do it: the telemetry removal in its transaction, then the account row.
    const client = await database.pool.connect();
    let requestId = '';
    try {
      await client.query('BEGIN');
      await lockAccountContents(client, bruno.accountId);
      requestId = await requestAccountTelemetryDeletion(client, { accountId: bruno.accountId, now: new Date(nowMs) });
      await client.query('DELETE FROM accounts WHERE id = $1', [bruno.accountId]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }

    await expect.poll(() => deletionBodies().length, { timeout: 30_000 }).toBe(1);
    const [remote] = deletionBodies();
    const body = JSON.parse(remote!.body) as { requestId: string; subject: string; copyIds: string[]; reportIds: string[] };
    expect(body).toMatchObject({ requestId, subject: brunoSubject });
    expect([...body.copyIds].sort()).toEqual(brunoCopies);
    for (const absent of [bruno.email, bruno.accountId, bruno.password, 'i16d-bruno', carlaSubject, carla.accountId]) expect(remote!.body).not.toContain(absent);

    // The request outlives the account, in Fondamenta's register too, and is never confirmed.
    await expect.poll(async () => (await database.pool.query<{ remote: string }>('SELECT remote FROM telemetry_deletion_requests WHERE id = $1', [requestId])).rows[0]?.remote, { timeout: 30_000 }).toBe('delivered_unconfirmed');
    expect((await database.pool.query('SELECT account_id, origin, local FROM telemetry_deletion_requests WHERE id = $1', [requestId])).rows).toEqual([{ account_id: null, origin: 'account_deletion', local: 'removed' }]);
    expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'telemetry_request' AND object_id = $1", [requestId])).rowCount).toBe(1);
    expect((await database.pool.query('SELECT 1 FROM content_telemetry_copies WHERE account_id = $1', [bruno.accountId])).rowCount).toBe(0);

    // Carla's copies are untouched and keep leaving.
    const carlaView = await carla.client.getTelemetrySent();
    expect(carlaView.deletionRequests).toEqual([]);
    expect(carlaView.sent.filter(({ level }) => level === 'content').every(({ status }) => status === 'sent')).toBe(true);
    expect(carlaView.sent.length).toBeGreaterThan(0);
  }, 600_000);

  it('without a collector that accepts it, the remote deletion stays pending, never confirmed, then undeliverable once what it names expired', async () => {
    refuseDeletions = true;
    const attempts = deletionBodies().length;
    const receipt = await carla.client.requestTelemetryDeletion({ commandId: newCommandId() });
    await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.local, { timeout: 30_000 }).toBe('removed');
    await expect.poll(() => deletionBodies().length, { timeout: 30_000 }).toBeGreaterThan(attempts + 1);
    const pending = (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)!;
    expect(pending).toMatchObject({ origin: 'learner', local: 'removed', remote: 'pending' });
    expect(pending.copyIds.length).toBeGreaterThan(0);
    expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'telemetry_request' AND object_id = $1", [receipt.requestId])).rowCount).toBe(1);

    // The copies it names expire at the collector 90 days after their collection: past them, nothing is left to deliver.
    nowMs = START + 90 * DAY + 60_000;
    await environment.restart();
    carla.cookie = '';
    connect(carla);
    await carla.client.login({ identifier: carla.email, password: carla.password });
    await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote, { timeout: 30_000 }).toBe('undeliverable');
  }, 600_000);
});

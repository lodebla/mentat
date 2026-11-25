// I16: the removal of the telemetry copies by pseudonym that the deletion of an account (F23) calls; a copy handed without an answer that
// says it was refused stays reachable; a learner with only Quality sends no pseudonym and deletes no aggregate; a collector that never
// accepts does not hold back the other requests; a remote deletion never accepted stays pending, then undeliverable. Real web, worker and
// Postgres. The deletion of the account is reproduced in one transaction, as F23 will do it (`lockAccountContents`,
// `requestAccountTelemetryDeletion`, then the account row), since F23 does not exist yet; the telemetry tables are read to observe what
// outlives the account, and written only to seed requests towards a dismissed collector.
import { randomUUID } from 'node:crypto';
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
type Study = { projectId: string; sessionId: string };

const DAY = 86_400_000;
const START = Date.parse('2026-04-06T09:00:00.000Z');
const TUTOR_MODEL = 'i16-deletion-model';
const QUIET_MS = 4_000;
let nowMs = START;
let environment: TestEnvironment;
let database: DatabaseConnection;
let collectorOrigin = '';
/** Content and quality: 'ok' answers 200, 'unavailable' 503 (a gateway: not a refusal), 'hang' never answers (the sender gives up at 2 s). */
let contentMode: 'ok' | 'unavailable' | 'hang' = 'ok';
/** Deletion requests are refused (503) while true. */
let refuseDeletions = false;
/** `status` 0: no answer was given. */
const deliveries: { path: string; body: string; status: number }[] = [];
const blank = () => ({ cookie: '', client: undefined as unknown as MentatClient, accountId: '' });
const admin: Account = { email: 'i16d-admin@example.test', password: 'a-long-i16d-admin-password', ...blank() };
const bruno: Account = { email: 'i16d-bruno@example.test', password: 'a-long-i16d-bruno-password', ...blank() };
const carla: Account = { email: 'i16d-carla@example.test', password: 'a-long-i16d-carla-password', ...blank() };
const dana: Account = { email: 'i16d-dana@example.test', password: 'a-long-i16d-dana-password', ...blank() };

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
    const body = Buffer.concat(parts).toString('utf8');
    const deletion = path.endsWith('/v1/deletions');
    if (!deletion && contentMode === 'hang') {
      deliveries.push({ path, body, status: 0 });
      return;
    }
    const status = deletion ? (refuseDeletions ? 503 : 200) : (contentMode === 'unavailable' ? 503 : 200);
    deliveries.push({ path, body, status });
    response.writeHead(status, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const contentRecords = (accepted: boolean): ContentRecord[] => deliveries.filter(({ path, status }) => path.endsWith('/v1/content') && (status === 200) === accepted)
  .flatMap(({ body }) => (JSON.parse(body) as { records: ContentRecord[] }).records);
const accepted = () => contentRecords(true);
const recordWith = (marker: string) => accepted().find((record) => JSON.stringify(record).includes(marker));
const unansweredWith = (marker: string) => contentRecords(false).find((record) => JSON.stringify(record).includes(marker));
const deletionBodies = () => deliveries.filter(({ path }) => path.endsWith('/v1/deletions'));
const deletionsOf = (requestId: string) => deletionBodies().filter(({ body }) => body.includes(requestId));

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

async function study(account: Account, topic: string): Promise<Study> {
  const { projectId } = await account.client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await account.client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  const snapshot = await account.client.getProject(projectId);
  const activation = await account.client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

/** Sends a message and waits for the Tutor's reply; returns the reply's entry. */
async function say(account: Account, { projectId, sessionId }: Study, text: string): Promise<string> {
  const tutorEntries = async () => (await account.client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  const before = (await tutorEntries()).length;
  const version = (await account.client.getProject(projectId)).focus.activationVersion;
  await account.client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 30_000 }).toBeGreaterThan(before);
  return (await tutorEntries()).at(-1)!.entryId;
}

async function talk(account: Account, topic: string, text: string): Promise<Study> {
  const conversation = await study(account, topic);
  await say(account, conversation, text);
  await expect.poll(() => recordWith(text)?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
  return conversation;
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
    for (const learner of [bruno, carla, dana]) {
      learner.accountId = (await admin.client.createAccount({ email: learner.email, password: learner.password, birthYear: 1994 })).accountId;
      connect(learner);
      await learner.client.login({ identifier: learner.email, password: learner.password });
      for (const disclosure of await learner.client.getProviderDisclosures()) await learner.client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
      // Dana shares only Quality.
      await learner.client.saveTelemetryPreferences({ account: { quality: true, content: learner !== dana } });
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
    const body = JSON.parse(remote!.body) as { requestId: string; subject: string; copyIds: string[] };
    expect(body).toMatchObject({ requestId, subject: brunoSubject });
    expect([...body.copyIds].sort()).toEqual(brunoCopies);
    expect(body).not.toHaveProperty('reportIds');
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

  it('keeps reachable a copy handed without a 2xx or a refusal (503, no answer): «esito incerto», named by a later erasure', async () => {
    const conversation = await study(carla, 'Collettore dietro un gateway');
    contentMode = 'unavailable';
    await say(carla, conversation, 'Durante il guasto gateway_i16d_c3');
    await expect.poll(() => unansweredWith('gateway_i16d_c3')?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    contentMode = 'hang';
    await say(carla, conversation, 'Senza risposta silenzio_i16d_d4');
    await expect.poll(() => unansweredWith('silenzio_i16d_d4')?.copyId ?? null, { timeout: 30_000 }).not.toBeNull();
    const gateway = unansweredWith('gateway_i16d_c3')!.copyId;
    const silent = unansweredWith('silenzio_i16d_d4')!.copyId;
    // The collector may hold them: never «prepared» or «never sent».
    await expect.poll(async () => (await carla.client.getTelemetrySent()).notSent.filter(({ copyId }) => [gateway, silent].includes(copyId)).map(({ status }) => status), { timeout: 30_000 }).toEqual(['uncertain', 'uncertain']);

    // The erasure of the session names both in its remote request, before they are ever accepted.
    contentMode = 'unavailable';
    const before = deletionBodies().length;
    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    await expect.poll(() => deletionBodies().length, { timeout: 30_000 }).toBeGreaterThan(before);
    const named = deletionBodies().slice(before).flatMap(({ body }) => (JSON.parse(body) as { copyIds: string[] }).copyIds);
    expect(named).toEqual(expect.arrayContaining([gateway, silent]));
    contentMode = 'ok';
  }, 600_000);

  it('for a learner sharing only Quality, a request stops her waiting facts, sends no pseudonym and leaves the instance reports sent', async () => {
    const conversation = await study(dana, 'Solo Qualità');
    const entryId = await say(dana, conversation, 'Una domanda di Dana');
    await dana.client.rephraseTutorEntry(conversation.projectId, { commandId: newCommandId(), sessionId: conversation.sessionId, expectedActivationVersion: (await dana.client.getProject(conversation.projectId)).focus.activationVersion, entryId, choice: 'example' });
    await expect.poll(async () => (await dana.client.getTelemetrySent()).sent.filter(({ level }) => level === 'quality').length, { timeout: 30_000 }).toBeGreaterThan(0);
    const reports = (await dana.client.getTelemetrySent()).sent.filter(({ level }) => level === 'quality').map(({ reportId }) => reportId!);

    const before = deletionBodies().length;
    const receipt = await dana.client.requestTelemetryDeletion({ commandId: newCommandId() });
    await expect.poll(async () => (await dana.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.remote, { timeout: 30_000 }).toBe('not_needed');
    await delay(QUIET_MS);
    expect(deletionBodies().slice(before).filter(({ body }) => reports.some((reportId) => body.includes(reportId)))).toEqual([]);
    const view = await dana.client.getTelemetrySent();
    expect(view.subject).toBeNull();
    expect((await database.pool.query('SELECT 1 FROM content_telemetry_subjects WHERE account_id = $1', [dana.accountId])).rowCount).toBe(0);
    for (const reportId of reports) expect(view.sent.find((entry) => entry.reportId === reportId)).toMatchObject({ status: 'sent' });
    expect((await database.pool.query('SELECT count(*)::int AS kept FROM quality_reports WHERE id = ANY($1::uuid[]) AND records IS NOT NULL', [reports])).rows[0]).toEqual({ kept: reports.length });
    // Her facts still waiting never leave.
    expect((await database.pool.query("SELECT 1 FROM quality_telemetry_sources WHERE account_id = $1 AND state IN ('pending', 'reserved')", [dana.accountId])).rowCount).toBe(0);
  }, 600_000);

  it('delivers a new request while many older ones wait for a dismissed collector', async () => {
    // Twenty requests of deleted accounts towards a collector that no longer answers, older than any other.
    for (let index = 0; index < 20; index += 1) {
      const requestId = randomUUID();
      await database.pool.query(
        `INSERT INTO telemetry_deletion_requests (id, account_id, origin, requested_at, subject, local, remote) VALUES ($1, NULL, 'account_deletion', $2, $3, 'removed', 'pending')`,
        [requestId, new Date(START - DAY), randomUUID()]);
      await database.pool.query(
        `INSERT INTO telemetry_deletion_items (request_id, object_id, destination, expires_at) VALUES ($1, $2, 'http://127.0.0.1:9', $3)`,
        [requestId, randomUUID(), new Date(START + 80 * DAY)]);
    }
    const conversation = await talk(carla, 'Dopo la dismissione', 'Messaggio da cancellare dismesso_i16d_e5');
    await delay(QUIET_MS);
    const earlier = (await carla.client.getTelemetrySent()).deletionRequests.map(({ requestId }) => requestId);
    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    const created = async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => !earlier.includes(requestId))?.requestId ?? null;
    await expect.poll(created, { timeout: 30_000 }).not.toBeNull();
    const requestId = (await created())!;
    await expect.poll(() => deletionsOf(requestId).length, { timeout: 30_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find((request) => request.requestId === requestId)?.remote, { timeout: 30_000 }).toBe('delivered_unconfirmed');
  }, 600_000);

  it('without a collector that accepts it, the remote deletion stays pending, never confirmed, then undeliverable once what it names expired', async () => {
    refuseDeletions = true;
    const receipt = await carla.client.requestTelemetryDeletion({ commandId: newCommandId() });
    await expect.poll(async () => (await carla.client.getTelemetrySent()).deletionRequests.find(({ requestId }) => requestId === receipt.requestId)?.local, { timeout: 30_000 }).toBe('removed');
    await expect.poll(() => deletionsOf(receipt.requestId).length, { timeout: 30_000 }).toBeGreaterThan(1);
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

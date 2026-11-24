// I14: the Quality aggregates through the public API with real web, worker and Postgres. The Quality tables are read only to observe what
// the worker keeps between runs (prepared, sent, withdrawn) and which projects their producers marked sensitive, never written.
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const TUTOR_MODEL = 'i14-quality-model';
const INTERNAL_HOST = 'git.interno-i14.test';
let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
/** 'ok' answers 200 at once; 'refuse' answers 503; 'slow' answers 200 after 1.5 s; 'hang' never answers (the sender gives up at 2 s). */
let collectorMode: 'ok' | 'refuse' | 'slow' | 'hang' = 'ok';
const reached: { at: number; body: string }[] = [];
const previousInternalHosts = process.env.MENTAT_GIT_INTERNAL_HOSTS;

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
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i14-quality', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: call }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const answer = (response: ServerResponse) => { response.writeHead(200, { 'content-type': 'application/json' }).end('{}'); };
const collector = createServer((request, response) => {
  const parts: Buffer[] = [];
  request.on('data', (part: Buffer) => { parts.push(part); });
  request.on('end', () => {
    const body = Buffer.concat(parts).toString('utf8');
    if (!body.includes('"level":"quality"')) {
      answer(response);
      return;
    }
    reached.push({ at: reached.length, body });
    if (collectorMode === 'ok') answer(response);
    else if (collectorMode === 'refuse') response.writeHead(503).end();
    else if (collectorMode === 'slow') setTimeout(() => { answer(response); }, 1_500);
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

/** A «Riformula» choice on the Tutor's explanation: a Quality fact of the project, with no text of its own in the aggregate. */
async function rephrase({ projectId, sessionId }: { projectId: string; sessionId: string }): Promise<void> {
  const tutorEntries = async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il procedimento.' });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 30_000 }).toBeGreaterThan(0);
  const [entry] = await tutorEntries();
  await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: entry!.entryId, choice: 'example' });
}

/** The preparations of the project as the worker keeps them. */
async function preparations(projectId: string) {
  return (await database.pool.query<{ id: string; records: unknown[] | null; sent_at: Date | null; erased_at: Date | null; project_id: string | null }>(
    'SELECT id, records, sent_at, erased_at, project_id FROM quality_telemetry_preparations WHERE project_id = $1', [projectId])).rows;
}

const reachedWith = (copyId: string) => reached.filter((entry) => entry.body.includes(copyId));
// The absence of a later request is observed over a few real runs of the worker process (1 s interval): another process, no fake clock.
const QUIET_MS = 4_000;
const authorize = (quality: boolean) => client.saveTelemetryPreferences({ account: { quality, content: false }, instance: { diagnostics: false, quality, content: false } });

describe('I14 Quality aggregates', () => {
  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    process.env.MENTAT_GIT_INTERNAL_HOSTS = INTERNAL_HOST;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${await listen(collector)}`,
      limits: { qualityTelemetryIntervalSeconds: 1 },
    });
    database = createDatabase(environment.databaseUrl, 2);
    client = new MentatClient({
      baseUrl: environment.baseUrl!,
      fetch: async (input, init = {}) => {
        const headers = new Headers(init.headers);
        if (cookie) headers.set('cookie', cookie);
        const response = await fetch(input, { ...init, headers });
        const setCookie = response.headers.get('set-cookie');
        if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
        return response;
      },
    });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i14-quality@example.test', password: 'a-long-i14-quality-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    await authorize(true);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (previousInternalHosts === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
    else process.env.MENTAT_GIT_INTERNAL_HOSTS = previousInternalHosts;
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('takes the sensitivity of a repository from its producer when the import is accepted (G06 token, G08 internal host), and keeps it after the source is gone', async () => {
    const marks = async (projectId: string) => (await database.pool.query<{ reason: string }>('SELECT reason FROM quality_sensitive_projects WHERE project_id = $1', [projectId])).rows;
    const ready = async (topic: string) => {
      const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
      await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
      return projectId;
    };

    // G06: a private repository read with the learner's token (the learner declares it private, as in tests/repository-import); no host is
    // reachable, so the import never completes: the classification came first.
    const tokenProject = await ready('Repository con token');
    await client.saveGitCredential({ sourceId: tokenProject, origin: 'https://git.esterno-i14.test', token: 'token-privato-i14-0001' });
    await client.importRepository(tokenProject, { commandId: newCommandId(), url: 'https://git.esterno-i14.test/team/privato.git', private: true });
    expect((await client.getProject(tokenProject)).repositoryImport).toMatchObject({ isPrivate: true });
    expect(await marks(tokenProject)).toEqual([{ reason: 'private_repository' }]);

    // G08: an internal host without any token.
    const internalProject = await ready('Host interno');
    await client.importRepository(internalProject, { commandId: newCommandId(), url: `https://${INTERNAL_HOST}/team/interno.git` });
    expect((await client.getProject(internalProject)).repositoryImport).toMatchObject({ isPrivate: true });
    expect(await marks(internalProject)).toEqual([{ reason: 'private_repository' }]);

    // A public repository is not sensitive when accepted; a public import that ends without completing leaves the project in doubt.
    const publicProject = await ready('Repository pubblico');
    await client.importRepository(publicProject, { commandId: newCommandId(), url: 'https://example.test/i14/pubblico.git' });
    expect((await client.getProject(publicProject)).repositoryImport).toMatchObject({ isPrivate: false });
    expect(await marks(publicProject)).toEqual([]);
    await expect.poll(async () => (await client.getProject(publicProject)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
    await rephrase({ projectId: publicProject, sessionId: (await client.activateSession(publicProject, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' })).refs.sessionId! });
    await expect.poll(() => marks(publicProject), { timeout: 30_000 }).toEqual([{ reason: 'doubt' }]);

    // Disconnecting the credential removes nothing of the mark.
    await client.disconnectGitCredential(tokenProject);
    expect(await marks(tokenProject)).toEqual([{ reason: 'private_repository' }]);
  }, 180_000);

  it('declares nothing sent while the collector refuses, then sends the same aggregate once with its original expiry', async () => {
    collectorMode = 'refuse';
    const conversation = await study('Collettore guasto');
    await rephrase(conversation);
    await expect.poll(async () => (await preparations(conversation.projectId)).length, { timeout: 30_000 }).toBe(1);
    const [pending] = await preparations(conversation.projectId);
    await expect.poll(() => reachedWith(pending!.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect((await preparations(conversation.projectId))[0]!.sent_at).toBeNull();

    collectorMode = 'ok';
    await expect.poll(async () => (await preparations(conversation.projectId))[0]!.sent_at, { timeout: 30_000 }).not.toBeNull();
    const attempts = reachedWith(pending!.id).map((entry) => JSON.parse(entry.body) as { records: { copyId: string; expiresAt: string; kind: string }[] });
    expect(new Set(attempts.flatMap((body) => body.records.filter((record) => record.copyId === pending!.id).map((record) => record.expiresAt))).size).toBe(1);
    const sentCount = reachedWith(pending!.id).length;
    await delay(QUIET_MS);
    expect(reachedWith(pending!.id).length).toBe(sentCount);
  }, 180_000);

  it('serializes an erasure with a request in flight: the aggregate is either never sent or kept only as a reference', async () => {
    // In flight, then answered: the erasure waits for the request, then keeps only what a deletion request needs.
    collectorMode = 'slow';
    const answered = await study('Cancellata durante l’invio');
    await rephrase(answered);
    await expect.poll(async () => (await preparations(answered.projectId)).length, { timeout: 30_000 }).toBe(1);
    const [inFlight] = await preparations(answered.projectId);
    await expect.poll(() => reachedWith(inFlight!.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--session', answered.sessionId])).toBe('Session erased.');
    const reference = (await database.pool.query<{ records: unknown; project_id: string | null; sent_at: Date | null; erased_at: Date | null }>(
      'SELECT records, project_id, sent_at, erased_at FROM quality_telemetry_preparations WHERE id = $1', [inFlight!.id])).rows;
    expect(reference).toEqual([{ records: null, project_id: null, sent_at: expect.any(Date), erased_at: expect.any(Date) }]);

    // Refused, then erased: it never leaves, and nothing of the project leaves later.
    collectorMode = 'refuse';
    const refused = await study('Cancellata prima dell’invio');
    await rephrase(refused);
    await expect.poll(async () => (await preparations(refused.projectId)).length, { timeout: 30_000 }).toBe(1);
    const [never] = await preparations(refused.projectId);
    await expect.poll(() => reachedWith(never!.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--session', refused.sessionId])).toBe('Session erased.');
    expect(await preparations(refused.projectId)).toEqual([]);
    collectorMode = 'ok';
    const barrier = await study('Barriera cancellazione');
    await rephrase(barrier);
    await expect.poll(async () => (await preparations(barrier.projectId))[0]?.sent_at ?? null, { timeout: 30_000 }).not.toBeNull();
    const after = reached.length;
    await delay(QUIET_MS);
    expect(reached.slice(after).some((entry) => entry.body.includes(never!.id))).toBe(false);
    expect(await preparations(refused.projectId)).toEqual([]);
  }, 240_000);

  it('applies a revocation saved while a request is in flight to every later request, even for aggregates already prepared', async () => {
    collectorMode = 'hang';
    const conversation = await study('Revoca durante l’invio');
    await rephrase(conversation);
    await expect.poll(async () => (await preparations(conversation.projectId)).length, { timeout: 30_000 }).toBe(1);
    const [prepared] = await preparations(conversation.projectId);
    await expect.poll(() => reachedWith(prepared!.id).length, { timeout: 30_000 }).toBeGreaterThan(0);

    // The save waits for the request the sender checked before it; once it returns no such request is left.
    await authorize(false);
    const revokedAt = reached.length;
    collectorMode = 'ok';
    await delay(QUIET_MS);
    expect(reached.slice(revokedAt)).toEqual([]);
    expect(await preparations(conversation.projectId)).toEqual([]);

    // A later consent does not bring back what was prepared before it.
    await authorize(true);
    const barrier = await study('Barriera revoca');
    await rephrase(barrier);
    await expect.poll(async () => (await preparations(barrier.projectId))[0]?.sent_at ?? null, { timeout: 30_000 }).not.toBeNull();
    expect(reached.slice(revokedAt).some((entry) => entry.body.includes(prepared!.id))).toBe(false);
  }, 180_000);

  it('never blocks the archive: the aggregates of an archived project wait unsent, and its facts are released for a restore', async () => {
    collectorMode = 'refuse';
    const conversation = await study('Archiviato');
    await rephrase(conversation);
    await expect.poll(async () => (await preparations(conversation.projectId)).length, { timeout: 30_000 }).toBe(1);
    const [pending] = await preparations(conversation.projectId);
    await expect.poll(() => reachedWith(pending!.id).length, { timeout: 30_000 }).toBeGreaterThan(0);
    // The archive takes no lock of the telemetry: it completes while the sender keeps retrying.
    await client.archiveProject(conversation.projectId, { commandId: newCommandId() });
    // The next run withdraws the unsent aggregate and releases its facts, which a restore would make eligible again.
    await expect.poll(() => preparations(conversation.projectId), { timeout: 30_000 }).toEqual([]);
    expect((await database.pool.query('SELECT 1 FROM quality_telemetry_sources WHERE project_id = $1', [conversation.projectId])).rowCount).toBe(0);
    collectorMode = 'ok';
    const after = reached.length;
    await delay(QUIET_MS);
    expect(reached.slice(after).some((entry) => entry.body.includes(pending!.id))).toBe(false);
    expect(await preparations(conversation.projectId)).toEqual([]);
  }, 180_000);
});

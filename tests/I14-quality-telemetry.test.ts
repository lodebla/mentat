// I14: the Quality reports through the public API with real web, worker and Postgres. The Quality tables are read only to observe what
// the worker keeps between runs (facts waiting, reserved, reported; reports sent or kept as a reference) and which projects their
// producers marked sensitive, never written. One learner here: the threshold of distinct learners is 1 (tests/I14-acceptance runs it at 2).
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { contrastAnswer } from './fixtures/contrast';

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
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string; parameters?: { properties?: { example?: object; message?: object } } } }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'explain')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    const properties = input.tools?.find((tool) => tool.function.name === 'explain')?.function.parameters?.properties;
    const args = properties?.example ? { ...contrastAnswer.args, conceptId: 'node-a' }
      : properties?.message ? { conceptId: 'node-a', message: 'Ecco i passaggi da seguire.' }
      : { conceptId: 'node-a', intent: 'Spiegare il procedimento', presentation: { message: 'Ecco come si procede.' } };
    const call = { name: 'explain', arguments: JSON.stringify(args) };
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
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

async function rephrase({ projectId, sessionId }: { projectId: string; sessionId: string }, choice: 'example' | 'contrast' | 'simplify' = 'example'): Promise<void> {
  const tutorEntries = async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor') ?? [];
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Spiegami il procedimento.' });
  await expect.poll(async () => (await tutorEntries()).length, { timeout: 90_000 }).toBeGreaterThan(0);
  const [entry] = await tutorEntries();
  await client.rephraseTutorEntry(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, entryId: entry!.entryId, choice });
}

/** The facts of the project as the Quality work tracks them: waiting, reserved by a report in flight, reported. */
async function facts(projectId: string) {
  return (await database.pool.query<{ state: string; report_id: string | null }>(
    'SELECT state, report_id FROM quality_telemetry_sources WHERE project_id = $1 ORDER BY source_kind, source_id', [projectId])).rows;
}

async function report(reportId: string) {
  return (await database.pool.query<{ records: unknown[] | null; sent_at: Date | null; erased_at: Date | null }>(
    'SELECT records, sent_at, erased_at FROM quality_reports WHERE id = $1', [reportId])).rows[0] ?? null;
}

/** The report a fact of the project is reserved by, once its request reached the collector. */
async function inFlight(projectId: string): Promise<string> {
  await expect.poll(async () => (await facts(projectId)).find((row) => row.state === 'reserved')?.report_id ?? null, { timeout: 90_000 }).not.toBeNull();
  const reportId = (await facts(projectId)).find((row) => row.state === 'reserved')!.report_id!;
  await expect.poll(() => reachedWith(reportId).length, { timeout: 90_000 }).toBeGreaterThan(0);
  return reportId;
}

const reachedWith = (reportId: string) => reached.filter((entry) => entry.body.includes(reportId));
const authorize = (quality: boolean) => client.saveTelemetryPreferences({ account: { quality, content: false }, instance: { diagnostics: false, quality, content: false } });

/**
 * A later fact reported: at least one whole run of the worker's Quality work has happened since the call, so the absence of anything
 * else can be read right after it. Returns the ids of the reports that carried it.
 */
async function barrier(topic: string): Promise<Set<string>> {
  const conversation = await study(topic);
  await rephrase(conversation);
  await expect.poll(async () => (await facts(conversation.projectId)).some((row) => row.state === 'reported'), { timeout: 90_000 }).toBe(true);
  return new Set((await facts(conversation.projectId)).flatMap(({ report_id }) => report_id ? [report_id] : []));
}

describe('I14 Quality aggregates', () => {
  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    process.env.MENTAT_GIT_INTERNAL_HOSTS = INTERNAL_HOST;
    environment = await createTestEnvironment({
      startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${await listen(collector)}`,
      limits: { qualityTelemetryIntervalSeconds: 1, qualityMinimumLearners: 1 },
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

  it('does not report a comparison or simplification as a «Riformula» choice', async () => {
    const conversation = await study('Confrontare due casi');
    const before = reached.length;
    await rephrase(conversation, 'contrast');
    await expect.poll(async () => (await client.getProject(conversation.projectId)).conversation?.entries.at(-1)?.example?.phase, { timeout: 90_000 }).toBe('contrast');
    const clarification = await study('Spiegare il procedimento');
    await rephrase(clarification, 'simplify');
    await expect.poll(async () => (await client.getProject(clarification.projectId)).conversation?.entries.at(-1)?.text, { timeout: 90_000 }).toBe('Ecco i passaggi da seguire.');
    await barrier('Riformula con un esempio');
    const choices = reached.slice(before).flatMap(({ body }) => JSON.parse(body).records as { kind: string; choice?: string }[])
      .filter(({ kind }) => kind === 'rephrase_choices');
    expect(choices).toEqual([expect.objectContaining({ choice: 'example', n: 1 })]);
  }, 180_000);

  it('takes the sensitivity of a repository from its producer when the import is accepted (G06 token, G08 internal host), and keeps it after the source is gone', async () => {
    const marks = async (projectId: string) => (await database.pool.query<{ reason: string }>('SELECT reason FROM quality_sensitive_projects WHERE project_id = $1', [projectId])).rows;
    const ready = async (topic: string) => {
      const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
      await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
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
    await expect.poll(async () => (await client.getProject(publicProject)).repositoryImport?.status, { timeout: 90_000 }).toBe('failed');
    await rephrase({ projectId: publicProject, sessionId: (await client.activateSession(publicProject, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' })).refs.sessionId! });
    await expect.poll(() => marks(publicProject), { timeout: 90_000 }).toEqual([{ reason: 'doubt' }]);

    // Disconnecting the credential removes nothing of the mark.
    await client.disconnectGitCredential(tokenProject);
    expect(await marks(tokenProject)).toEqual([{ reason: 'private_repository' }]);
  }, 180_000);

  it('declares nothing sent while the collector refuses, then reports the same facts once', async () => {
    collectorMode = 'refuse';
    const conversation = await study('Collettore guasto');
    const before = reached.length;
    await rephrase(conversation);
    await expect.poll(() => reached.length, { timeout: 90_000 }).toBeGreaterThan(before);
    // A refused report is withdrawn and its facts wait again: nothing is attested as sent.
    await expect.poll(async () => (await facts(conversation.projectId)).map((row) => row.state), { timeout: 90_000 }).toContain('pending');
    expect((await facts(conversation.projectId)).some((row) => row.state === 'reported')).toBe(false);

    collectorMode = 'ok';
    await expect.poll(async () => (await facts(conversation.projectId)).every((row) => row.state === 'reported'), { timeout: 90_000 }).toBe(true);
    const [reported] = await facts(conversation.projectId);
    expect(await report(reported!.report_id!)).toMatchObject({ sent_at: expect.any(Date), erased_at: null });
    const body = JSON.parse(reachedWith(reported!.report_id!).at(-1)!.body) as { reportId: string; learners: number; collectedAt: string; expiresAt: string; records: unknown[] };
    expect(body).toMatchObject({ reportId: reported!.report_id, learners: 1, collectedAt: expect.any(String), expiresAt: expect.any(String) });
    const sentCount = reachedWith(reported!.report_id!).length;
    await barrier('Barriera reinvio');
    expect(reachedWith(reported!.report_id!).length).toBe(sentCount);
    expect((await facts(conversation.projectId)).every((row) => row.report_id === reported!.report_id)).toBe(true);
  }, 180_000);

  it('keeps only a reference of a report erased while its request is in flight, and never sends erased facts', async () => {
    collectorMode = 'slow';
    const answered = await study('Cancellata durante l’invio');
    await rephrase(answered);
    const reportId = await inFlight(answered.projectId);
    // The erasure does not wait for the collector: whether it commits before or after the answer, the report keeps only a reference.
    expect(await environment.runCli(['erase', '--session', answered.sessionId])).toBe('Session erased.');
    await expect.poll(() => report(reportId), { timeout: 90_000 }).toEqual({ records: null, sent_at: expect.any(Date), erased_at: expect.any(Date) });

    // Refused, then erased: it never leaves, and nothing of the project leaves later.
    collectorMode = 'refuse';
    const refused = await study('Cancellata prima dell’invio');
    const before = reached.length;
    await rephrase(refused);
    await expect.poll(() => reached.length, { timeout: 90_000 }).toBeGreaterThan(before);
    expect(await environment.runCli(['erase', '--session', refused.sessionId])).toBe('Session erased.');
    await expect.poll(() => facts(refused.projectId), { timeout: 90_000 }).toEqual([]);
    collectorMode = 'ok';
    await barrier('Barriera cancellazione');
    expect(await facts(refused.projectId)).toEqual([]);
  }, 240_000);

  it('applies a revocation saved while a request is in flight: the report stays only as a reference, and nothing later leaves', async () => {
    collectorMode = 'slow';
    const conversation = await study('Revoca durante l’invio');
    await rephrase(conversation);
    const reportId = await inFlight(conversation.projectId);

    // The save does not wait for the request; the confirmation sees the revocation and keeps what a deletion request needs.
    await authorize(false);
    const revokedAt = reached.length;
    await expect.poll(() => report(reportId), { timeout: 90_000 }).toEqual({ records: null, sent_at: expect.any(Date), erased_at: expect.any(Date) });
    collectorMode = 'ok';
    const another = await study('Dopo la revoca');
    await rephrase(another);

    // A later consent does not bring back what was produced before it; nothing left while Quality was revoked: every report since the
    // revocation is the one that carried the facts produced after the new consent.
    await authorize(true);
    const after = await barrier('Barriera revoca');
    expect(reached.slice(revokedAt).filter((entry) => ![...after].some((reportId) => entry.body.includes(reportId)))).toEqual([]);
    expect((await facts(another.projectId)).some((row) => row.state === 'reported')).toBe(false);
  }, 180_000);

  it('never blocks the archive: the facts of an archived project wait, unsent, for a restore', async () => {
    collectorMode = 'refuse';
    const conversation = await study('Archiviato');
    const before = reached.length;
    await rephrase(conversation);
    await expect.poll(() => reached.length, { timeout: 90_000 }).toBeGreaterThan(before);
    // The archive takes no lock of the telemetry: it completes while the sender keeps retrying.
    await client.archiveProject(conversation.projectId, { commandId: newCommandId() });
    collectorMode = 'ok';
    await expect.poll(async () => (await facts(conversation.projectId)).map((row) => row.state), { timeout: 90_000 }).toEqual(['pending']);
    await barrier('Barriera archivio');
    expect((await facts(conversation.projectId)).map((row) => row.state)).toEqual(['pending']);
  }, 180_000);
});

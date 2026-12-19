// I13: the Content copies through the public API with real web, worker and Postgres; the copies table is read only to observe what
// is kept between runs (pending, sent, withdrawn), never written.
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo, Server } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { searchOrigin, webOrigin } from './fixtures/web-search';

const TUTOR_MODEL = 'i13-copies-model';
let environment: TestEnvironment;
let search: Awaited<ReturnType<typeof searchOrigin>>;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let collectorFails = true;
/** The collector keeps the request open past the 2 s of the sender, recording what reached it. */
let collectorHangs = false;
const collected: string[] = [];
const reached: string[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { model: string; tools?: { function: { name: string } }[]; messages?: { role: string; content: unknown }[] };
    if (input.model !== TUTOR_MODEL || !(input.tools ?? []).some((tool) => tool.function.name === 'ask')) {
      response.writeHead(400).end('Unexpected model or tool set.');
      return;
    }
    // «storico:<sessionId>» makes the Tutor read that past session first and repeat it.
    const messages = input.messages ?? [];
    const lastUser = messages.map((message) => message.role).lastIndexOf('user');
    const read = messages.slice(lastUser + 1).find((message) => message.role === 'tool');
    const sessionId = /storico:([0-9a-f-]{36})/.exec(lastUser < 0 ? '' : JSON.stringify(messages[lastUser]!.content))?.[1];
    const call = sessionId && !read && (input.tools ?? []).some((tool) => tool.function.name === 'read_history')
      ? { name: 'read_history', arguments: JSON.stringify({ sessionId }) }
      : { name: 'ask', arguments: JSON.stringify({ conceptId: 'node-a', intent: 'Capire il procedimento', presentation: { message: read ? `Ho letto: ${JSON.stringify(read.content).slice(0, 1000)}` : 'Come procedi?' }, response: { kind: 'free_text' } }) };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i13-copies', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } } : {}) })}\n\n`;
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
    // The deletion requests of the erasures (I16) are accepted and not counted: this collector records the Content copies.
    if (!(request.url ?? '').endsWith('/v1/content')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    reached.push(Buffer.concat(parts).toString('utf8'));
    if (collectorHangs) return;
    if (collectorFails) {
      response.writeHead(503).end();
      return;
    }
    collected.push(Buffer.concat(parts).toString('utf8'));
    response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
});

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

const sent = () => collected.join('\n');

/** What the worker keeps of the copy whose record carries the marker. */
async function copyWith(marker: string) {
  const rows = await database.pool.query<{ record: { expiresAt: string; collectedAt: string } | null; sent_at: Date | null; erased_at: Date | null }>(
    `SELECT record, sent_at, erased_at FROM content_telemetry_copies WHERE record::text LIKE '%' || $1 || '%'`, [marker]);
  return rows.rows[0] ?? null;
}

async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Procedere', expectedCapabilities: 'Spiegare' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId, sessionId: activation.refs.sessionId! };
}

async function say({ projectId, sessionId }: { projectId: string; sessionId: string }, text: string): Promise<void> {
  const tutorEntries = async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await expect.poll(tutorEntries, { timeout: 90_000 }).toBeGreaterThan(before);
}

describe('I13 Content copies', () => {
  beforeAll(async () => {
    const providerUrl = `http://127.0.0.1:${await listen(provider)}/v1`;
    search = await searchOrigin();
    environment = await createTestEnvironment({
      webSearchOrigin: webOrigin, egress: search.egress,
      startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${await listen(collector)}`,
      limits: { contentTelemetryIntervalSeconds: 1 },
    });
    database = createDatabase(environment.databaseUrl);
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i13-copies@example.test', password: 'a-long-i13-copies-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: TUTOR_MODEL,
      endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
    await client.saveTelemetryPreferences({ account: { quality: false, content: true }, instance: { diagnostics: false, quality: false, content: true } });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    await search?.close();
    for (const server of [provider, collector]) {
      if (!server.listening) continue;
      const closed = once(server, 'close');
      server.closeAllConnections();
      server.close();
      await closed;
    }
  }, 60_000);

  it('declares nothing sent while the collector refuses, then sends the same copy with its original expiry', async () => {
    const conversation = await study('Collettore guasto');
    await say(conversation, 'Procedo con calma copiaRitentata_5c1d');
    await expect.poll(() => copyWith('copiaRitentata_5c1d'), { timeout: 90_000 }).not.toBeNull();
    const pending = await copyWith('copiaRitentata_5c1d');
    expect(pending?.sent_at).toBeNull();
    expect(sent()).not.toContain('copiaRitentata_5c1d');

    collectorFails = false;
    await expect.poll(sent, { timeout: 90_000 }).toContain('copiaRitentata_5c1d');
    const delivered = (JSON.parse(collected.find((body) => body.includes('copiaRitentata_5c1d'))!) as { records: { text?: string; expiresAt: string; collectedAt: string }[] })
      .records.find((record) => record.text?.includes('copiaRitentata_5c1d'))!;
    expect(delivered).toMatchObject({ expiresAt: pending!.record!.expiresAt, collectedAt: pending!.record!.collectedAt });
    // The worker records the send once the collector's answer reached it, just after the collector saw the copy.
    await expect.poll(async () => (await copyWith('copiaRitentata_5c1d'))?.sent_at ?? null, { timeout: 90_000 }).not.toBeNull();
  }, 180_000);

  it('closes the copies not yet sent when the project is archived, and sends nothing of it later', async () => {
    collectorFails = true;
    const conversation = await study('Archiviato');
    await say(conversation, 'Prima di archiviare copiaArchiviata_6d2e');
    await expect.poll(() => copyWith('copiaArchiviata_6d2e'), { timeout: 90_000 }).not.toBeNull();
    await client.archiveProject(conversation.projectId, { commandId: newCommandId() });
    expect(await copyWith('copiaArchiviata_6d2e')).toBeNull();

    collectorFails = false;
    const barrier = await study('Barriera archivio');
    await say(barrier, 'Dopo l’archiviazione barrieraArchivio_7e3f');
    await expect.poll(sent, { timeout: 90_000 }).toContain('barrieraArchivio_7e3f');
    expect(sent()).not.toContain('copiaArchiviata_6d2e');
  }, 180_000);

  it('withdraws the copies of an erased session and keeps of a sent one only what a deletion request needs', async () => {
    collectorFails = false;
    const conversation = await study('Da cancellare');
    await say(conversation, 'Inviato e poi cancellato copiaCancellata_8f4a');
    await expect.poll(sent, { timeout: 90_000 }).toContain('copiaCancellata_8f4a');
    const rows = async () => (await database.pool.query<{ id: string; sent_at: Date | null }>(
      'SELECT id, sent_at FROM content_telemetry_copies WHERE session_id = $1', [conversation.sessionId])).rows;
    await expect.poll(async () => (await rows()).every((row) => row.sent_at !== null), { timeout: 90_000 }).toBe(true);
    const copyIds = (await rows()).map(({ id }) => id);
    expect(copyIds.length).toBeGreaterThan(0);

    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    const erased = (await database.pool.query<{ record: unknown; project_id: string | null; session_id: string | null; sent_at: Date | null; erased_at: Date | null }>(
      'SELECT record, project_id, session_id, sent_at, erased_at FROM content_telemetry_copies WHERE id = ANY($1::uuid[])', [copyIds])).rows;
    expect(erased).toHaveLength(copyIds.length);
    for (const row of erased) {
      expect(row).toMatchObject({ record: null, project_id: null, session_id: null });
      expect(row.sent_at).not.toBeNull();
      expect(row.erased_at).not.toBeNull();
    }
    expect(await copyWith('copiaCancellata_8f4a')).toBeNull();
  }, 180_000);

  it('keeps the reference of a copy erased while the collector holds it, for a remote deletion request', async () => {
    collectorFails = false;
    collectorHangs = true;
    const conversation = await study('Invio in corso');
    await say(conversation, 'Durante l’invio copiaInVolo_9b5c');
    await expect.poll(() => reached.join('\n'), { timeout: 90_000 }).toContain('copiaInVolo_9b5c');
    const copyIds = (await database.pool.query<{ id: string }>(
      'SELECT id FROM content_telemetry_copies WHERE session_id = $1 AND attempted_at IS NOT NULL', [conversation.sessionId])).rows.map(({ id }) => id);
    expect(copyIds.length).toBeGreaterThan(0);

    expect(await environment.runCli(['erase', '--session', conversation.sessionId])).toBe('Session erased.');
    collectorHangs = false;
    const kept = (await database.pool.query<{ record: unknown; source_id: string | null; category: string | null; erased_at: Date | null }>(
      'SELECT record, source_id, category, erased_at FROM content_telemetry_copies WHERE id = ANY($1::uuid[])', [copyIds])).rows;
    expect(kept).toHaveLength(copyIds.length);
    for (const row of kept) expect(row).toMatchObject({ record: null, source_id: null, category: null, erased_at: expect.any(Date) });
  }, 180_000);

  it('fixes as private a turn that read another session, even after an erasure rewrites its read marks', async () => {
    collectorFails = false;
    const past = await study('Sessione letta');
    await say(past, 'Da rileggere storicoLetto_0c6d');
    const reader = await study('Chi rilegge');
    await say(reader, `Rileggi storico:${past.sessionId}`);
    const readingTurn = (await database.pool.query<{ id: string }>(
      `SELECT id FROM tutor_turns WHERE session_id = $1 AND read_sources::text LIKE '%storico:%'`, [reader.sessionId])).rows[0]?.id;
    expect(readingTurn).toBeDefined();
    expect(JSON.stringify((await client.getProject(reader.projectId)).conversation?.entries)).toContain('Ho letto');

    // Any session erasure removes the history labels of every turn of the account; the turn stays excluded.
    const other = await study('Da cancellare per prima');
    expect(await environment.runCli(['erase', '--session', other.sessionId])).toBe('Session erased.');
    const turn = (await database.pool.query<{ read_sources: string[]; content_excluded: boolean }>(
      'SELECT read_sources, content_excluded FROM tutor_turns WHERE id = $1', [readingTurn])).rows[0]!;
    expect(turn.read_sources.some((label) => label.startsWith('storico:'))).toBe(false);
    expect(turn.content_excluded).toBe(true);

    const barrier = await study('Barriera storico');
    await say(barrier, 'Dopo la cancellazione barrieraStorico_1d7e');
    await expect.poll(sent, { timeout: 90_000 }).toContain('barrieraStorico_1d7e');
    const records = collected.flatMap((body) => (JSON.parse(body) as { records: { author?: string; text?: string }[] }).records);
    expect(records.filter((record) => record.text?.includes('Ho letto')).length).toBe(0);
  }, 180_000);

  it('keeps notebook conversations private even after removing the last source', async () => {
    collectorFails = false;
    const chat = await study('Lettura privata');
    const clip = await client.updateNotebook(chat.projectId, { commandId: newCommandId(), change: { action: 'append', markdown: 'Ritaglio privato_7af2' } });
    const page = await client.getNotebookDocument(chat.projectId, clip.refs.sourceId!);
    await say(chat, 'Citazione privata_8bf3');
    await client.updateNotebook(chat.projectId, { commandId: newCommandId(), change: { action: 'remove', sourceId: page.sourceId, version: page.version } });
    await say(chat, 'Rilettura privata_9cf4');
    await say(await study('Barriera letture'), 'BarrieraNotebook_9af2');
    await expect.poll(sent, { timeout: 90_000 }).toContain('BarrieraNotebook_9af2');
    for (const marker of ['privato_7af2', 'privata_8bf3', 'privata_9cf4']) {
      expect(await copyWith(marker)).toBeNull();
      expect(sent()).not.toContain(marker);
    }
  }, 180_000);

  it('does not send the conversation of a project that authorised external search, even after revocation', async () => {
    const chat = await study('Risorse esterne');
    await client.setWebSearch(chat.projectId, { commandId: newCommandId(), provider: webOrigin, expectedVersion: 0, enabled: true, publicTerms: 'fisica' });
    await say(chat, 'RicercaRiservata_88f3');
    await client.setWebSearch(chat.projectId, { commandId: newCommandId(), provider: webOrigin, expectedVersion: 1, enabled: false });
    await say(chat, 'RicercaRevocata_8ac1');
    await say(await study('Barriera ricerca'), 'BarrieraWeb_57c4');
    await expect.poll(sent, { timeout: 90_000 }).toContain('BarrieraWeb_57c4');
    for (const marker of ['RicercaRiservata_88f3', 'RicercaRevocata_8ac1']) {
      expect(await copyWith(marker)).toBeNull();
      expect(sent()).not.toContain(marker);
    }
  }, 180_000);

  it('keeps an import accepted before I13, without its privacy fields, readable in the public history', async () => {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Storico', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'https://example.test/i13/history.git' });
    expect((await client.getProject(projectId)).repositoryImport).toMatchObject({ isPrivate: false });
    const before = await client.getProjectEventHistory(projectId);
    // The facts as a pre-I13 database holds them: no classification, no notice in the stored snapshots.
    const legacy = await database.pool.query(
      `UPDATE project_events SET data = jsonb_set(data, '{repositoryImport}', (data->'repositoryImport') - 'isPrivate' - 'contentNotice')
       WHERE project_id = $1 AND jsonb_typeof(data->'repositoryImport') = 'object'`, [projectId]);
    expect(legacy.rowCount).toBeGreaterThan(0);
    const after = await client.getProjectEventHistory(projectId);
    expect(after.events.map((event) => event.eventId)).toEqual(before.events.map((event) => event.eventId));
  }, 120_000);
});

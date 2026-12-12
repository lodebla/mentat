// G13 public API: text attachments sent with a Tutor message (limits, atomicity, identity, export, privacy).
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let askedConcept = 'node-a';
const ask = () => ({ conceptId: askedConcept, intent: 'Check', presentation: { message: 'Che cosa hai allegato?' }, response: { kind: 'free_text' } });
const CONTENT_MARKER = 'contenutoPrivato_5e1d';
const NAME_MARKER = 'appunti-riservati_77.md';

let environment: TestEnvironment;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
let release: (() => void) | undefined;
let reached: (() => void) | undefined;
let hold = false;
const HELD_MESSAGE = 'Primo messaggio in attesa';
const collected: string[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.on('data', (part: Buffer) => { body += part.toString(); });
  request.on('end', () => {
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    const send = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call-0', type: 'function', function: { name: 'ask', arguments: JSON.stringify(ask()) } }] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    };
    // Only the first turn of the queued-message test is held: turns of other tests' projects are answered at once.
    if (hold && body.includes(HELD_MESSAGE)) { hold = false; release = send; reached?.(); } else send();
  });
});
const collector = createServer((request, response) => {
  let body = '';
  request.on('data', (part: Buffer) => { body += part.toString(); });
  request.on('end', () => { collected.push(body); response.writeHead(200); response.end('{}'); });
});

async function listen(server: typeof provider): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Server did not bind.');
  return address.port;
}

const file = (name: string, content: string | Uint8Array) => ({ name, contentBase64: Buffer.from(content).toString('base64') });
const megabyteFile = (name: string, fill: string) => file(name, Buffer.alloc(1_000_000, fill));

async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Allegati', expectedCapabilities: 'Inviare file' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
  return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
}

async function refusal(promise: Promise<unknown>): Promise<{ file: string; reason: string; message: string }> {
  const error = await promise.then(() => null, (failure: unknown) => failure);
  expect(error).toBeInstanceOf(MentatApiError);
  const failure = error as MentatApiError;
  expect(failure.status).toBe(422);
  const details = failure.details as unknown as { error: string; file: string; reason: string };
  expect(details.error).toBe('attachment_refused');
  return { file: details.file, reason: details.reason, message: failure.message };
}

beforeAll(async () => {
  const providerPort = await listen(provider);
  const collectorPort = await listen(collector);
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, telemetryDestination: `http://127.0.0.1:${collectorPort}` });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g13-api@example.test', password: 'a-long-g13-api-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${providerPort}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
  if (!endpoint) throw new Error('Missing endpoint credential.');
  await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 120_000);

afterAll(async () => {
  release?.();
  await database?.pool.end();
  await environment?.close();
  for (const server of [provider, collector]) {
    if (!server.listening) continue;
    const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed;
  }
}, 60_000);

describe('G13 text attachments through send_tutor_message', () => {
  it('keeps exact bytes with a stable original identity, exportable only from its project, indexed in the shared trigram table', async () => {
    const { projectId, sessionId } = await study('Identità degli allegati');
    const other = await study('Altro progetto');
    expect((await client.getProject(projectId)).hadAttachments).toBeUndefined();
    const bytes = Buffer.from(`\uFEFFriga uno ${CONTENT_MARKER}\r\nè così\n`);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ecco il file', attachments: [file('dati.json.bin', bytes)] });
    const snapshot = await client.getProject(projectId);
    const [attachment] = snapshot.attachments ?? [];
    expect(snapshot.hadAttachments).toBe(true);
    expect(attachment).toMatchObject({ name: 'dati.json.bin', logicalPath: 'allegati/dati.json.bin', status: 'active', byteSize: bytes.byteLength, messageEntryId: receipt.refs.entryId,
      source: { sourceKind: 'attachment', attachmentId: attachment!.attachmentId, digest: createHash('sha256').update(bytes).digest('hex'), derivation: 'original' } });
    expect(snapshot.conversation?.entries.find((entry) => entry.entryId === receipt.refs.entryId)?.attachmentIds).toEqual([attachment!.attachmentId]);
    expect(Buffer.from(await client.getAttachmentContent(projectId, attachment!.attachmentId)).equals(bytes)).toBe(true);
    // Confined to its project: the same ID is not reachable through another project.
    await expect(client.getAttachmentContent(other.projectId, attachment!.attachmentId)).rejects.toMatchObject({ status: 404 });
    expect((await client.getProject(other.projectId)).attachments ?? []).toEqual([]);
    // Stored once in Postgres beside the repository contents, so the shared pg_trgm index finds it.
    const indexed = await database.pool.query<{ digest: string }>(
      "SELECT c.digest FROM repository_contents c JOIN project_attachments a ON a.account_id=c.account_id AND a.digest=c.digest WHERE a.id=$1 AND c.search_text LIKE '%' || $2 || '%'",
      [attachment!.attachmentId, CONTENT_MARKER]);
    expect(indexed.rows).toEqual([{ digest: attachment!.source!.digest }]);
    const connection = await database.pool.connect();
    try {
      await connection.query('SET enable_seqscan = off');
      const plan = await connection.query(`EXPLAIN SELECT digest FROM repository_contents WHERE search_text LIKE '%${CONTENT_MARKER}%'`);
      expect(JSON.stringify(plan.rows)).toContain('repository_contents_search_trgm_idx');
    } finally {
      await connection.query('RESET enable_seqscan');
      connection.release();
    }
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 150_000);

  it('enforces 1 MB per file and ten files per message, refusing the whole message with file and reason', async () => {
    const { projectId, sessionId } = await study('Limiti per messaggio');
    const base = { sessionId, expectedActivationVersion: 1, text: 'Troppo' };
    expect(await refusal(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), attachments: [file('piccolo.txt', 'ok'), file('grande.txt', Buffer.alloc(1_000_001, 'a'))] })))
      .toMatchObject({ file: 'grande.txt', reason: 'file_too_large', message: expect.stringMatching(/grande\.txt.*1 MB/) });
    const eleven = Array.from({ length: 11 }, (_, index) => file(`f${index + 1}.txt`, `file ${index + 1}`));
    expect(await refusal(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), attachments: eleven })))
      .toMatchObject({ file: 'f11.txt', reason: 'too_many_files' });
    expect(await refusal(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), attachments: [file('latin1.csv', Buffer.from([0x63, 0xe0, 0x0a]))] })))
      .toMatchObject({ file: 'latin1.csv', reason: 'not_utf8' });
    // A NUL byte is valid UTF-8 but not text: the whole message is refused too, naming that file.
    await expect(client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), attachments: [file('valido.md', '# ok'), file('binario.txt', Buffer.from([0x61, 0x00, 0x62]))] }))
      .rejects.toThrow(/binario\.txt/);
    const refused = await client.getProject(projectId);
    expect(refused.attachments ?? []).toEqual([]);
    expect(refused.hadAttachments).toBeUndefined();
    expect(refused.conversation?.entries.filter((entry) => entry.author === 'learner')).toEqual([]);
    // A refused message does not record, even in the history, that the project ever had attachments.
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).not.toMatch(/valido\.md|binario\.txt|latin1\.csv|grande\.txt|attachment/i);
    await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: 'Al limite', attachments: [...eleven.slice(0, 9), megabyteFile('esatto.txt', 'b')] });
    expect((await client.getProject(projectId)).attachments).toHaveLength(10);
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 150_000);

  it('accepts a message with its text files as immutable sources, once, giving files with the same name distinct paths', async () => {
    const { projectId, sessionId } = await study('Allegati con lo stesso nome');
    const command = {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ecco i miei appunti',
      attachments: [file('note.txt', 'prima nota àè'), file('note.txt', 'seconda nota'), file('replica.ts', '// il mio replica.ts')],
    };
    await client.sendTutorMessage(projectId, command);
    await client.sendTutorMessage(projectId, command);
    const snapshot = await client.getProject(projectId);
    const attachments = snapshot.attachments ?? [];
    expect(attachments).toHaveLength(3);
    expect(new Set(attachments.map((entry) => entry.attachmentId)).size).toBe(3);
    expect(new Set(attachments.map((entry) => entry.logicalPath)).size).toBe(3);
    expect(attachments.every((entry) => entry.status === 'active')).toBe(true);
    // The message itself was accepted once.
    expect((snapshot.conversation?.entries ?? []).filter((entry) => entry.text === 'Ecco i miei appunti')).toHaveLength(1);
    // Its Tutor turn ends here, not during a later test.
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 150_000);

  it('keeps the 20 MB active project limit atomic under concurrent sends and repeated commandIds', async () => {
    const { projectId, sessionId } = await study('Limite del progetto');
    const send = (commandId: string, text: string, fill: string) => client.sendTutorMessage(projectId, { commandId, sessionId, expectedActivationVersion: 1, text,
      attachments: Array.from({ length: 10 }, (_, index) => megabyteFile(`${fill}-${index}.txt`, fill)) });
    await send(newCommandId(), 'Primi dieci', 'a');
    const left = newCommandId();
    const right = newCommandId();
    const outcomes = await Promise.allSettled([send(left, 'Sinistra', 'b'), send(right, 'Destra', 'c'), send(left, 'Sinistra', 'b'), send(right, 'Destra', 'c')]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    expect(fulfilled).toHaveLength(2);
    const [first, second] = fulfilled as PromiseFulfilledResult<{ commandId: string; refs: Record<string, string> }>[];
    expect(first!.value.commandId).toBe(second!.value.commandId);
    expect(first!.value.refs.entryId).toBe(second!.value.refs.entryId);
    for (const outcome of outcomes.filter((entry) => entry.status === 'rejected')) {
      expect((outcome.reason as MentatApiError).details).toMatchObject({ error: 'attachment_refused', reason: 'project_limit' });
    }
    const snapshot = await client.getProject(projectId);
    const attachments = snapshot.attachments ?? [];
    expect(attachments).toHaveLength(20);
    expect(new Set(attachments.map((entry) => entry.attachmentId)).size).toBe(20);
    expect(new Set(attachments.map((entry) => entry.logicalPath)).size).toBe(20);
    expect(attachments.reduce((total, entry) => total + entry.byteSize, 0)).toBe(20_000_000);
    const winner = first!.value.commandId === left ? 'Sinistra' : 'Destra';
    const learner = snapshot.conversation?.entries.filter((entry) => entry.author === 'learner').map((entry) => entry.text);
    expect(learner?.filter((text) => text === winner)).toHaveLength(1);
    expect(learner).not.toContain(winner === 'Sinistra' ? 'Destra' : 'Sinistra');
    expect(await refusal(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ancora', attachments: [file('uno-in-più.txt', 'x')] })))
      .toMatchObject({ file: 'uno-in-più.txt', reason: 'project_limit', message: expect.stringContaining('20 MB') });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 240_000);

  it('accepts attachments with a message queued behind a running turn, in the same transaction', async () => {
    const { projectId, sessionId } = await study('Allegati in coda');
    const { promise: providerReached, resolve } = Promise.withResolvers<void>();
    reached = resolve;
    hold = true;
    try {
      await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: HELD_MESSAGE });
      await providerReached;
      const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'In coda con allegato', attachments: [file('coda.md', '# in coda')] });
      expect(receipt.status).toBe('completed');
      const snapshot = await client.getProject(projectId);
      const queued = snapshot.conversation?.entries.find((entry) => entry.entryId === receipt.refs.entryId);
      expect(queued).toMatchObject({ delivery: 'queued', attachmentIds: [snapshot.attachments?.[0]?.attachmentId] });
      expect(snapshot.attachments).toMatchObject([{ name: 'coda.md', status: 'active', messageEntryId: receipt.refs.entryId }]);
    } finally {
      hold = false;
      release?.();
      release = undefined;
    }
    // Both turns (the released one and the queued message's) end here, not during a later test.
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 150_000);

  it('never puts attachment names or contents into the telemetry copy', async () => {
    const { projectId, sessionId } = await study('Telemetria senza allegati');
    const before = collected.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Messaggio con allegato', attachments: [file(NAME_MARKER, `segreto ${CONTENT_MARKER}`)] });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.author === 'tutor'), { timeout: 60_000 }).toBe(true);
    await expect.poll(() => collected.length, { timeout: 90_000 }).toBeGreaterThan(before);
    const exported = collected.join('\n');
    for (const forbidden of [NAME_MARKER, CONTENT_MARKER, 'allegati/']) expect(exported).not.toContain(forbidden);
  }, 150_000);

  it('scopes the attachment identity of a command to its account: the same commandId carries files for two accounts', async () => {
    const password = 'a-long-g13-second-password';
    const account = await client.createAccount({ email: 'g13-second@example.test', password, birthYear: 1992 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: account.email, password }) });
    expect(login.status).toBe(200);
    const secondCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const second = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      headers.set('cookie', secondCookie);
      return fetch(input, { ...init, headers });
    } });
    for (const disclosure of await second.getProviderDisclosures()) await second.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const mine = await study('Comando condiviso, primo account');
    const project = await second.createProject({ commandId: newCommandId(), topic: 'Comando condiviso, secondo account', goal: { expectedKnowledge: 'Allegati', expectedCapabilities: 'Inviare file' } });
    await expect.poll(async () => (await second.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
    const activation = await second.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    const commandId = newCommandId();
    const first = await client.sendTutorMessage(mine.projectId, { commandId, sessionId: mine.sessionId, expectedActivationVersion: 1, text: 'Dal primo', attachments: [file('uno.txt', 'contenuto del primo')] });
    const other = await second.sendTutorMessage(project.projectId, { commandId, sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Dal secondo', attachments: [file('due.txt', 'contenuto del secondo')] });
    expect(other.refs.entryId).not.toBe(first.refs.entryId);
    const [firstAttachment] = (await client.getProject(mine.projectId)).attachments ?? [];
    const [secondAttachment] = (await second.getProject(project.projectId)).attachments ?? [];
    expect(firstAttachment).toMatchObject({ name: 'uno.txt', messageEntryId: first.refs.entryId });
    expect(secondAttachment).toMatchObject({ name: 'due.txt', messageEntryId: other.refs.entryId });
    // Repeating each command returns its own receipt and stores nothing more.
    expect((await client.sendTutorMessage(mine.projectId, { commandId, sessionId: mine.sessionId, expectedActivationVersion: 1, text: 'Dal primo', attachments: [file('uno.txt', 'contenuto del primo')] })).refs.entryId).toBe(first.refs.entryId);
    expect((await second.sendTutorMessage(project.projectId, { commandId, sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Dal secondo', attachments: [file('due.txt', 'contenuto del secondo')] })).refs.entryId).toBe(other.refs.entryId);
    expect((await client.getProject(mine.projectId)).attachments).toHaveLength(1);
    expect((await second.getProject(project.projectId)).attachments).toHaveLength(1);
    // Both Tutor turns end here: a later test changes the concept the provider asks about.
    await expect.poll(async () => (await client.getProject(mine.projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    await expect.poll(async () => (await second.getProject(project.projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
  }, 150_000);

  it('erases every public copy of the attachment metadata: later snapshots in the history leave nothing of the erased file', async () => {
    const { projectId, sessionId } = await study('Metadati negli snapshot');
    const bytes = 'contenuto-di-diagnosi-riservata_c7a2';
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Allegato riservato', attachments: [file('diagnosi-riservata.txt', bytes)] });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    const erased = (await client.getProject(projectId)).attachments![0]!;
    // A file of another session of the project must survive the erasure.
    const other = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true });
    askedConcept = 'node-b';
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: other.refs.sessionId!, expectedActivationVersion: 2, text: 'Un altro file', attachments: [file('altro-file.txt', 'nessun segreto')] });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    askedConcept = 'node-a';
    const keep = (await client.getProject(projectId)).attachments!.find((entry) => entry.name === 'altro-file.txt')!;
    // A later project fact snapshots the whole attachment list.
    await client.setSearchExclusion(projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    await environment.runCli(['erase', '--session', sessionId]);
    const pages: string[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      pages.push(JSON.stringify(page.events));
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    const history = pages.join('\n');
    for (const forbidden of ['diagnosi-riservata', erased.attachmentId, erased.source!.digest, erased.logicalPath, bytes]) expect(history).not.toContain(forbidden);
    const snapshot = JSON.stringify(await client.getProject(projectId));
    for (const forbidden of ['diagnosi-riservata', erased.attachmentId]) expect(snapshot).not.toContain(forbidden);
    // The permanent fact and the other session's file survive, in the current view and in the snapshots that listed it.
    const after = await client.getProject(projectId);
    expect(after.hadAttachments).toBe(true);
    expect(after.attachments?.map((entry) => entry.attachmentId)).toEqual([keep.attachmentId]);
    expect(history).toContain(keep.attachmentId);
  }, 150_000);

  it.each(['session', 'project'] as const)('removes attachments and their contents on targeted %s erasure', async (kind) => {
    const { projectId, sessionId } = await study(`Cancellazione ${kind}`);
    const marker = `cancellami_${kind}_31b9`;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Da cancellare', attachments: [file('via.txt', marker)] });
    const [attachment] = (await client.getProject(projectId)).attachments ?? [];
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    await environment.runCli(['erase', `--${kind}`, kind === 'session' ? sessionId : projectId]);
    const remaining = await database.pool.query("SELECT 1 FROM project_attachments WHERE id=$1 UNION ALL SELECT 1 FROM repository_contents WHERE search_text LIKE '%' || $2 || '%'", [attachment!.attachmentId, marker]);
    expect(remaining.rowCount).toBe(0);
  }, 150_000);
});

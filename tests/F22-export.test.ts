// F22 integration: the archive on the disk (written by the real worker, erased when the export is withdrawn), the telemetry copies and
// their pseudonym left out while the text the copy was taken from stays in the exported conversation (assertions moved from I16: the copy
// is written at the database boundary, its id and pseudonym read in «Dati inviati»), the in-app notice of a ready export on the pages
// (M3), only the owner's data even when another account's rows sit beside them, and the withdrawal by the automatic erasure of an
// attachment (G16).
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { createDatabase, eraseExpiredAttachments } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Jar = { cookie: string };
type ExportView = { exportId: string; status: string; downloadUrl: string | null; expiresAt: string | null; completedAt: string | null };

const PASSWORD = 'a-long-f22-password';
const NOW = new Date('2026-03-02T10:00:00.000Z');
const PLAN_A = 'apro gli appunti f22-int';
const PLAN_B = 'spengo il telefono f22-int';
const COPY_TEXT = 'copia telemetrica di Ada f22-int';
const SENT_MARKER = 'testo inviato di Ada f22-int-sent';
const READY_NOTICE = 'La tua esportazione dei dati è pronta';
const ATTACHMENT_TEXT = '# Appunti di Ada f22-int\nIl ritardo di replica cresce col carico.\n';
const DAY = 86_400_000;

let environment: TestEnvironment | undefined;
let pool: ReturnType<typeof createDatabase>['pool'] | undefined;
let admin: MentatClient;

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => NOW } });
  pool = createDatabase(environment.databaseUrl).pool;
  admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith({ cookie: '' }) });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'f22-int-admin@example.test', password: PASSWORD, birthYear: 1980 });
}, 120_000);

afterAll(async () => {
  await pool?.end();
  pool = undefined;
  await environment?.close();
  environment = undefined;
}, 60_000);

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

function zipEntries(archive: Buffer): Map<string, string> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, string>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const compressedSize = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + compressedSize);
    entries.set(name, (method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return entries;
}

async function learner(username: string): Promise<{ jar: Jar; accountId: string }> {
  const account = await admin.createAccount({ email: `${username}@example.test`, username, password: PASSWORD, birthYear: 1995 });
  const jar: Jar = { cookie: '' };
  await new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(jar) }).login({ identifier: username, password: PASSWORD });
  return { jar, accountId: account.accountId };
}

async function post(jar: Jar, path: string, body: object): Promise<Response> {
  return fetchWith(jar)(`${environment!.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function view(jar: Jar): Promise<ExportView> {
  return await (await fetchWith(jar)(`${environment!.baseUrl}/api/account/data-export`)).json() as ExportView;
}

/** The page a learner opens: the in-app notice of a ready export is part of every page. */
async function home(jar: Jar): Promise<string> {
  return (await fetchWith(jar)(`${environment!.baseUrl}/`)).text();
}

describe('F22 export: the archive on the disk, telemetry copies left out, withdrawn by an erasure', () => {
  it('writes the archive to the export directory without telemetry copies or pseudonyms, and erases the file when an erasure withdraws it', async () => {
    const ada = await learner('f22intada');
    const bruno = await learner('f22intbruno');
    expect((await post(ada.jar, '/api/commands/save_return_plan', { commandId: newCommandId(), text: PLAN_A })).status).toBe(200);
    expect((await post(bruno.jar, '/api/commands/save_return_plan', { commandId: newCommandId(), text: PLAN_B })).status).toBe(200);

    // Ada's message in a study session, and a content telemetry copy taken from it, sent, with her pseudonym: written at the database
    // boundary as T02 and I13/I16 record them (producing a real copy needs a collector and a Content opt-in); what the export must leave out
    // is then read where the learner reads it, «Dati inviati». The copy holds one more field the conversation does not.
    const projectId = randomUUID();
    const sessionId = randomUUID();
    const turnId = randomUUID();
    const entryId = randomUUID();
    await pool!.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Repliche f22-int', 'ready', $3, $3)", [projectId, ada.accountId, NOW]);
    await pool!.query("INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'repliche', 'active', 1, $4, $4)", [sessionId, ada.accountId, projectId, NOW]);
    await pool!.query("INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at) VALUES ($1, $2, $3, $4, 1, 'completed', $5, $5)", [turnId, sessionId, projectId, ada.accountId, NOW]);
    await pool!.query("INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text) VALUES ($1, $2, $3, $4, 1, 'learner', $5)", [entryId, sessionId, projectId, turnId, `Inviato ${SENT_MARKER}`]);
    await pool!.query('INSERT INTO content_telemetry_subjects (account_id, pseudonym, conversation_key) VALUES ($1, $2, $3)', [ada.accountId, randomUUID(), Buffer.alloc(32, 7)]);
    await pool!.query(
      `INSERT INTO content_telemetry_copies (id, account_id, project_id, source_kind, source_id, source_seq, category, record, collected_at, expires_at, attempted_at, sent_at, destination)
       VALUES ($1, $2, $3, 'tutor_entry', $4, 1, 'transcript', $5::jsonb, $6, $7, $6, $6, 'https://collector.example.test')`,
      [randomUUID(), ada.accountId, projectId, entryId, JSON.stringify({ text: `Inviato ${SENT_MARKER}`, note: COPY_TEXT }), NOW, new Date(NOW.getTime() + 86_400_000)],
    );
    const sent = await (await fetchWith(ada.jar)(`${environment!.baseUrl}/api/telemetry/sent`)).json() as { subject: string | null; sent: { copyId?: string }[] };
    const pseudonym = sent.subject!;
    const copyId = sent.sent.find((entry) => entry.copyId)!.copyId!;
    expect(pseudonym).toMatch(/^[0-9a-f-]{36}$/);
    expect(copyId).toMatch(/^[0-9a-f-]{36}$/);

    expect(await home(ada.jar)).not.toContain(READY_NOTICE);
    const requested = await post(ada.jar, '/api/commands/request_data_export', { commandId: newCommandId() });
    expect(requested.status).toBe(202);
    const { exportId } = await requested.json() as { exportId: string };
    await expect.poll(async () => (await view(ada.jar)).status, { timeout: 120_000 }).toBe('completed');
    const completed = await view(ada.jar);

    // The file on the disk is the archive that is downloaded, named by the id only.
    const file = join(environment!.exportDirectory, `${exportId}.zip`);
    expect(existsSync(file)).toBe(true);
    const response = await fetchWith(ada.jar)(`${environment!.baseUrl}${completed.downloadUrl}`);
    expect(response.status).toBe(200);
    const downloaded = Buffer.from(await response.arrayBuffer());
    expect(downloaded.equals(readFileSync(file))).toBe(true);
    const everything = [...zipEntries(downloaded).values()].join('\n');
    expect(everything).toContain(PLAN_A);
    // The text the copy was taken from stays in the exported conversation; the copy, its id and the pseudonym do not.
    expect(zipEntries(downloaded).get(`sessions/${projectId}/${sessionId}.md`)).toContain(SENT_MARKER);
    for (const absent of [copyId, pseudonym, COPY_TEXT, PLAN_B, bruno.accountId, PASSWORD]) expect(everything).not.toContain(absent);
    // The app tells Ada on the page she opens, with the link; not Bruno.
    const page = await home(ada.jar);
    expect(page).toContain(READY_NOTICE);
    expect(page).toContain(completed.downloadUrl!);
    expect(await home(bruno.jar)).not.toContain(READY_NOTICE);

    // Erasing the return plan withdraws the export that holds it: no longer downloadable, and its file is gone from the disk.
    expect(await environment!.runCli(['erase', '--return-plan', ada.accountId])).toBe('Return plan erased.');
    expect(await view(ada.jar)).toMatchObject({ exportId, status: 'expired', downloadUrl: null });
    expect((await fetchWith(ada.jar)(`${environment!.baseUrl}${completed.downloadUrl}`)).status).toBe(410);
    await expect.poll(() => existsSync(file), { timeout: 60_000 }).toBe(false);
    expect(await home(ada.jar)).not.toContain(READY_NOTICE);
    // Bruno's export is untouched by Ada's erasure and contains none of hers.
    const brunoRequest = await post(bruno.jar, '/api/commands/request_data_export', { commandId: newCommandId() });
    expect(brunoRequest.status).toBe(202);
    await expect.poll(async () => (await view(bruno.jar)).status, { timeout: 120_000 }).toBe('completed');
    const brunoArchive = Buffer.from(await (await fetchWith(bruno.jar)(`${environment!.baseUrl}${(await view(bruno.jar)).downloadUrl}`)).arrayBuffer());
    const brunoText = [...zipEntries(brunoArchive).values()].join('\n');
    expect(brunoText).toContain(PLAN_B);
    for (const absent of [ada.accountId, copyId, pseudonym, COPY_TEXT, SENT_MARKER]) expect(brunoText).not.toContain(absent);
  }, 600_000);

  it('exports the personal Markdown and notes, then withdraws the archive when the source is removed', async () => {
    const { jar } = await learner('f22notebook');
    const student = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith(jar) });
    const { projectId } = await student.createProject({ commandId: newCommandId(), topic: 'Figure', goal: { expectedKnowledge: 'Area', expectedCapabilities: 'Calcolare' } });
    await expect.poll(async () => (await student.getProject(projectId)).status).toBe('ready');
    const markdown = '# Area\n\n$A = bh$\n\n![Base \\[m\\]](data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==)';
    const { refs } = await student.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'append', markdown } });
    const { sourceId, version } = await student.getNotebookDocument(projectId, refs.sourceId!);
    await student.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'mark', passage: { sourceId, version, start: 2, end: 6 }, kind: 'note', note: 'Distinguere dal perimetro' } });
    expect((await post(jar, '/api/commands/request_data_export', { commandId: newCommandId() })).status).toBe(202);
    await expect.poll(async () => (await view(jar)).status, { timeout: 120_000 }).toBe('completed');
    const { downloadUrl } = await view(jar);
    const download = () => fetchWith(jar)(`${environment!.baseUrl}${downloadUrl}`);
    const archive = zipEntries(Buffer.from(await (await download()).arrayBuffer()));
    expect(archive.get(`notebook/${projectId}/Appunti.md`)).toBe(markdown);
    expect([...archive.values()].join('\n')).toContain('Distinguere dal perimetro');
    expect(JSON.parse(archive.get('data/projects.json')!)).toMatchObject({ records: [{ projectId, webSearchProvider: null, webSearchTerms: null }] });
    expect(archive.get('README.md')).toContain('webSearchTerms');
    await student.updateNotebook(projectId, { commandId: newCommandId(), change: { action: 'remove', sourceId, version } });
    expect((await download()).status).toBe(410);
  }, 180_000);

  it('withdraws a ready export when the archived attachment it holds is erased at the end of its restore window, and erases the file', async () => {
    const ada = await learner('f22intcarla');
    // An attachment archived 29 days ago, at the database boundary as G13/G16 store it: still restorable, so still in the export.
    const projectId = randomUUID();
    const attachmentId = randomUUID();
    const bytes = Buffer.from(ATTACHMENT_TEXT);
    const digest = createHash('sha256').update(bytes).digest('hex');
    await pool!.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Join f22-int', 'ready', $3, $3)", [projectId, ada.accountId, NOW]);
    await pool!.query('INSERT INTO repository_contents (account_id, digest, byte_size, content, created_at) VALUES ($1, $2, $3, $4, $5)', [ada.accountId, digest, bytes.length, bytes, NOW]);
    await pool!.query(
      `INSERT INTO project_attachments (id, account_id, project_id, message_entry_id, command_id, position, name, logical_path, digest, byte_size, status, sent_at, archived_at)
       VALUES ($1, $2, $3, $4, $5, 0, 'appunti.md', $6, $7, $8, 'archived', $9, $9)`,
      [attachmentId, ada.accountId, projectId, randomUUID(), randomUUID(), `attachments/${attachmentId}/appunti.md`, digest, bytes.length, new Date(NOW.getTime() - 29 * DAY)],
    );

    const requested = await post(ada.jar, '/api/commands/request_data_export', { commandId: newCommandId() });
    expect(requested.status).toBe(202);
    const { exportId } = await requested.json() as { exportId: string };
    await expect.poll(async () => (await view(ada.jar)).status, { timeout: 120_000 }).toBe('completed');
    const completed = await view(ada.jar);
    const file = join(environment!.exportDirectory, `${exportId}.zip`);
    const archive = zipEntries(Buffer.from(await (await fetchWith(ada.jar)(`${environment!.baseUrl}${completed.downloadUrl}`)).arrayBuffer()));
    expect(archive.get(`attachments/${projectId}/${attachmentId}/appunti.md`)).toBe(ATTACHMENT_TEXT);

    // Two days later the restore window has run out: the sweep erases the attachment, and with it the export that holds its bytes.
    expect((await eraseExpiredAttachments(pool!, { now: new Date(NOW.getTime() + 2 * DAY), restoreWindowDays: 30 })).erased).toEqual([attachmentId]);
    expect(await view(ada.jar)).toMatchObject({ exportId, status: 'expired', downloadUrl: null });
    expect((await fetchWith(ada.jar)(`${environment!.baseUrl}${completed.downloadUrl}`)).status).toBe(410);
    await expect.poll(() => existsSync(file), { timeout: 60_000 }).toBe(false);
  }, 600_000);
});

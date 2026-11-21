// G16 beyond the acceptance: where the content of an erased attachment lives, checked on every table of the database, and what the erasure keeps.
// The sweep is called in process with the clock moved (the acceptance covers the real worker); the harness is the one of tests/G16-acceptance.test.ts.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, eraseExpiredAttachments, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
const DAY = 86_400_000;
/** The tables that keep the text of an erased file because they are the learner's history (messages with their citations, shown or retired items, evidences, public events). */
const HISTORY_TABLES = ['exercise_administrations', 'exercise_preparations', 'project_events', 'tutor_entries'];
/** The instant every process reads at its start: moving it needs `environment.restart()`. */
let now = new Date('2026-01-02T03:04:05.000Z');
/** Active attachments of a project may hold at most this many bytes in these tests. */
const ACTIVE_LIMIT = 300;
const SHARED_MARKER = 'marcatoreComune_dd44';
const DEMO_MARKER = 'demoEsempio_bb22';
const REPO_MARKER = 'applyReplicaLag_b6d0';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let root = '';
let cookie = '';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
const scripts: ScriptedCall[][] = [];
/** Every provider request body that reached the Tutor, in order. */
const tutorRequests: string[] = [];
/** While positive and no scripted call is left, the Tutor endpoint answers 503 (a provider outage), one per request. */
let tutorOutages = 0;
/** Requests of the background roles, with what each one was offered. */
const roleRequests: { role: string; readTools: boolean; body: string }[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const explain = (conceptId: string, presentation: object = { message: 'Ricevuto.' }): ScriptedCall => ({ name: 'explain', args: { conceptId, intent: 'Rispondere', presentation } });
const read = (path: string, extra: object = {}): ScriptedCall => ({ name: 'read_file', args: { path, ...extra } });

interface RoleInput { itemId?: string; level?: number; difficultyBand?: string; draft?: object; repositoryReads?: unknown[]; attachments?: { path: string; name: string; byteSize: number }[] }
const userInput = (messages: { role: string; content: unknown }[]): RoleInput => {
  const last = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  const text = (typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('')).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '');
  if (!text.startsWith('{')) return {};
  const parsed = JSON.parse(text) as RoleInput & { context?: unknown };
  return parsed;
};
const common = (data: RoleInput, itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: data.difficultyBand ?? 'intermediate',
  level: data.level ?? 1, estimatedDurationSeconds: 60, version: 1, status: 'draft' });
const draftFor = (data: RoleInput, itemId: string): object => data.attachments?.length
  ? { ...common(data, itemId), type: 'multiple_choice', prompt: 'Secondo l’appunto citato, per che fattore si moltiplica il ritardo?', codeRefs: [{ path: data.attachments[0]!.path, startLine: 2, endLine: 2 }],
    options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }] }
  : { ...common(data, itemId), type: 'multiple_choice', prompt: 'Quanto vale il ritardo per ms = 1?', options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }] };
const concept = (id: string, extra: object = {}) => ({ id, title: id, estimatedMinutes: 30, prerequisiteIds: ['replica'], ...extra });

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const readTools = offered.includes('read_file');
    const data = userInput(input.messages);
    let call: ScriptedCall;
    if (offered.includes('propose_roadmap')) {
      roleRequests.push({ role: 'roadmap', readTools, body });
      call = { name: 'propose_roadmap', args: {
        version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: 'Orientarsi nel calcolo del ritardo', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Leggere gli appunti', conceptIds: ['replica'] }],
      } };
    } else if (offered.includes('propose_roadmap_patch')) {
      roleRequests.push({ role: 'patch', readTools, body });
      if (readTools && data.attachments?.length && !data.repositoryReads?.length) call = read(data.attachments[0]!.path);
      else call = { name: 'propose_roadmap_patch', args: { operations: [{ type: 'add_concept',
        concept: concept(data.attachments?.length ? 'lag' : 'lag-solo', data.attachments?.length ? { codeRefs: [{ path: data.attachments[0]!.path, startLine: 1, endLine: 1 }] } : {}),
        targets: [{ id: `t-${data.attachments?.length ? 'lag' : 'lag-solo'}`, revision: '1', statement: 'Spiegare il ritardo', requiredLevel: 2 }] }] } };
    } else if (offered.includes('submit_exercise_draft')) {
      roleRequests.push({ role: 'generator', readTools, body });
      const itemId = data.itemId ?? crypto.randomUUID();
      call = readTools && data.attachments?.length && !data.repositoryReads?.length ? read(data.attachments[0]!.path) : { name: 'submit_exercise_draft', args: { item: draftFor(data, itemId) } };
    } else if (offered.includes('submit_solver_feedback')) {
      roleRequests.push({ role: 'solver', readTools, body });
      call = readTools && data.attachments?.length && !data.repositoryReads?.length ? { name: 'list_files', args: { path: '' } }
        : { name: 'submit_solver_feedback', args: { answer: 'o1', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      roleRequests.push({ role: 'decision', readTools, body });
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else {
      tutorRequests.push(body);
      if (scripts.length === 0 && tutorOutages > 0) {
        tutorOutages--;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{"error":"outage"}');
        return;
      }
      call = scripts.shift()?.[0] ?? explain('replica');
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

const file = (name: string, text: string) => ({ name, contentBase64: Buffer.from(text).toString('base64') });

async function study(topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read my notes' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  return project.projectId;
}

/** Sends a message and waits until its Tutor turn closes (one more Tutor entry). */
async function say(projectId: string, sessionId: string, version: number, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const tutorEntries = async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !entry.interrupted).length;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(tutorEntries, { timeout: 60_000 }).toBe(before + 1);
}

async function approvedProject(topic: string): Promise<string> {
  const projectId = await study(topic);
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere gli appunti' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 40_000 }).toBe('proposed');
  const proposed = await client.getProject(projectId);
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return projectId;
}

async function settledPreparations(projectId: string, atLeast = 1) {
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(atLeast);
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 120_000 }).toBe(true);
  return (await client.getProject(projectId)).exercisePreparations ?? [];
}

async function closeEasy(projectId: string, exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 30_000 }).toBe('evaluated');
}

async function poolItems(projectId: string): Promise<Map<string, unknown>> {
  const rows = await database.pool.query<{ work_id: string; final_item: unknown }>("SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND status='admitted' ORDER BY work_id", [projectId]);
  return new Map(rows.rows.map((row) => [row.work_id, row.final_item]));
}

/** Every event of the public history, page by page: one page holds at most 100 (the original asked for 500, which the API refuses). */
async function allEvents(projectId: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('G16 acceptance: thirty days after archiving, the attachment content is really erased, the pedagogical history stays', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g14-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), '# Replica demo\n');
    writeFileSync(join(source, 'src', 'replica.ts'), `export function ${REPO_MARKER}(ms: number): number {\n  return ms * 2;\n}\n`);
    git('add', '.');
    git('commit', '-m', 'fixture');
    // A second repository whose own tree has an «allegati/» folder: one file the learner's attachment will shadow, one folder of examples.
    const collisions = join(root, 'learner', 'collisions');
    mkdirSync(join(collisions, 'allegati', 'esempi'), { recursive: true });
    const collisionGit = (...args: string[]) => execFileSync('git', args, { cwd: collisions, stdio: 'ignore' });
    collisionGit('init', '-b', 'main');
    collisionGit('config', 'user.email', 'learner@example.test');
    collisionGit('config', 'user.name', 'Learner');
    writeFileSync(join(collisions, 'allegati', 'appunti.md'), `# Copia\n${OLD_MARKER}\n${SHARED_MARKER} nel repository\n`);
    writeFileSync(join(collisions, 'allegati', 'esempi', 'demo.ts'), `export const ${DEMO_MARKER} = 1;\n`);
    collisionGit('add', '.');
    collisionGit('commit', '-m', 'fixture');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true, clock: { now: () => now }, limits: { attachments: { maxActiveProjectBytes: ACTIVE_LIMIT } } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g16b@example.test', username: 'learner', password: 'a-long-g16b-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  /** A project whose pool holds items citing an attachment; `opened` is an administered, unanswered exercise citing it. */
  async function citedAttachment(topic: string) {
    const projectId = await approvedProject(topic);
    const initial = await settledPreparations(projectId);
    const first = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await closeEasy(projectId, first.refs.exerciseId!);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const second = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await settledPreparations(projectId, initial.length + 1);
    await closeEasy(projectId, second.refs.exerciseId!);
    const opened = (await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 })).refs.exerciseId!;
    expect((await client.getExercise(projectId, opened)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    await settledPreparations(projectId);
    const citing = [...(await poolItems(projectId)).values()].filter((item) => JSON.stringify(item).includes(attachment.attachmentId)).map((item) => (item as { itemId: string }).itemId);
    return { projectId, attachment, opened, citing, answeredBefore: first.refs.exerciseId! };
  }

  const restore = (projectId: string, attachmentId: string, commandId = newCommandId()) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/restore_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, attachmentId }),
  });
  const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];

  /** Moves the injected clock forward and restarts every process so that they read it; the session is renewed. */
  async function travel(days: number): Promise<void> {
    now = new Date(now.getTime() + days * DAY);
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'g16b@example.test', password: 'a-long-g16b-password' });
  }

  const archive = (projectId: string, attachmentId: string) => client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId });
  const sweep = (days: number) => eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + days * DAY + 1000), restoreWindowDays: 30 });

  /** Every table of the database whose rows, cast to text, hold the marker; the bytes of the stored copies are looked for apart. */
  async function tablesHolding(marker: string): Promise<string[]> {
    const tables = await database.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE' ORDER BY 1");
    const hits: string[] = [];
    for (const { table_name: table } of tables.rows) {
      const found = await database.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${table}" t WHERE t::text LIKE $1`, [`%${marker}%`]);
      if (found.rows[0]!.n > 0) hits.push(table);
    }
    const copies = await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM repository_contents WHERE position(convert_to($1, \'UTF8\') in content) > 0', [marker]);
    if (copies.rows[0]!.n > 0) hits.push('repository_contents');
    return hits;
  }

  it('leaves the text of the file only where the learner history keeps it, and nowhere that can be read as a source', async () => {
    const { projectId, attachment, opened } = await citedAttachment('Dove finisce il contenuto');
    await closeEasy(projectId, opened);
    const sessionId = (await client.getProject(projectId)).focus.activeSessionId!;
    scripts.push([explain('replica', { message: 'Guarda la nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] })]);
    await say(projectId, sessionId, 1, 'Mostrami la nota');
    // A Tutor turn that read the node (its recent evidence carries the excerpt) and then failed keeps that read for its retry.
    scripts.push([{ name: 'read_node', args: { conceptId: 'replica' } }]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi il nodo' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    // A summary made while the file was active. Summaries are written by a provider call after many entries: this one is seeded with the columns the real ones have.
    const account = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    await database.pool.query(
      `INSERT INTO context_summaries (id, account_id, project_id, session_id, kind, text, first_seq, covered_seq, source_entry_ids, attachment_ids, created_at)
       VALUES ($1, $2, $3, NULL, 'chat', $4, 1, 1, '{}', ARRAY[$5]::uuid[], $6)`, [crypto.randomUUID(), account, projectId, `Riassunto: ${NOTE_MARKER}`, attachment.attachmentId, now]);
    await archive(projectId, attachment.attachmentId);
    await settledPreparations(projectId);
    const before = await tablesHolding(NOTE_MARKER);
    for (const table of ['context_summaries', 'repository_contents']) expect(before).toContain(table);
    expect(before).toContain('tutor_turns');

    expect((await sweep(30)).erased).toEqual([attachment.attachmentId]);
    // What remains is the learner's history: the messages and their citations, the items shown or retired, the answers and evidences, the public events.
    console.log('DEBUG-RAW', JSON.stringify((await database.pool.query("SELECT substr(raw_output::text, greatest(position($1 in raw_output::text) - 400, 1), 800) AS around, (SELECT role FROM model_configurations m WHERE m.model_config_id = a.model_config_id) AS role FROM provider_attempts a WHERE raw_output::text LIKE $2", [NOTE_MARKER, `%${NOTE_MARKER}%`])).rows));
    expect((await tablesHolding(NOTE_MARKER)).sort()).toEqual(HISTORY_TABLES);
    expect((await database.pool.query('SELECT 1 FROM tutor_turns WHERE project_id = $1 AND confirmed_reads::text LIKE $2', [projectId, `%${NOTE_MARKER}%`])).rowCount).toBe(0);
    expect((await database.pool.query("SELECT status, digest, byte_size, deleted_at FROM project_attachments WHERE id = $1", [attachment.attachmentId])).rows[0]).toMatchObject({ status: 'deleted', digest: null, byte_size: 0, deleted_at: new Date(now.getTime() + 30 * DAY + 1000) });
    expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'attachment' AND object_id = $1", [attachment.attachmentId])).rowCount).toBe(1);
    // Once is enough: the next pass finds nothing, and the register still has one line.
    expect((await sweep(31)).erased).toEqual([]);
  }, 900_000);

  it('keeps the bytes while another active file of the account still has them, erases the file that expired, and refuses its restore', async () => {
    const projectId = await approvedProject('Stessi byte');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Due copie', [file('vecchio.md', NOTE_TEXT), file('attivo.md', NOTE_TEXT)]);
    const all = await attachmentsOf(projectId);
    const old = all.find((entry) => entry.name === 'vecchio.md')!;
    const active = all.find((entry) => entry.name === 'attivo.md')!;
    await archive(projectId, old.attachmentId);
    expect((await sweep(30)).erased).toEqual([old.attachmentId]);

    expect(await (await authenticatedFetch(`${environment.baseUrl}${active.contentUrl}`)).text()).toBe(NOTE_TEXT);
    expect((await authenticatedFetch(`${environment.baseUrl}${old.contentUrl}`)).status).toBeGreaterThanOrEqual(400);
    const refused = await restore(projectId, old.attachmentId);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ conflictType: 'attachment_deleted' });
    const view = (await attachmentsOf(projectId)).find((entry) => entry.attachmentId === old.attachmentId)!;
    expect(view).toMatchObject({ name: 'vecchio.md', status: 'deleted', deletedAt: new Date(now.getTime() + 30 * DAY + 1000).toISOString(), byteSize: 0 });
    expect(view).not.toHaveProperty('source');
    expect(view).not.toHaveProperty('contentUrl');
  }, 600_000);

  it('does not erase an attachment on the last day of its window, nor an active one', async () => {
    const projectId = await approvedProject('Ultimo giorno');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Due file', [file('limite.md', 'limite\n'), file('attivo.md', 'attivo\n')]);
    const limit = (await attachmentsOf(projectId)).find((entry) => entry.name === 'limite.md')!;
    await archive(projectId, limit.attachmentId);
    // Exactly thirty days: the restore is still accepted at this instant (G15), so the sweep must not take it.
    expect((await eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + 30 * DAY), restoreWindowDays: 30 })).erased).toEqual([]);
    expect((await attachmentsOf(projectId)).map((entry) => [entry.name, entry.status])).toEqual([['limite.md', 'archived'], ['attivo.md', 'active']]);
    expect((await eraseExpiredAttachments(database.pool, { now: new Date(now.getTime() + 30 * DAY + 1), restoreWindowDays: 30 })).erased).toEqual([limit.attachmentId]);
    expect((await attachmentsOf(projectId)).map((entry) => [entry.name, entry.status])).toEqual([['limite.md', 'deleted'], ['attivo.md', 'active']]);
  }, 600_000);
});

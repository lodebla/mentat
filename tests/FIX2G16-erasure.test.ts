// FIX2G16: the erasure of an expired attachment takes the account lock before anything it shares with other erasures, finds the reads of a generator on demand,
// and tells a read of the file from an id that only appears in the text. Harness copied from tests/FIXG16-erasure-reach.test.ts.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import { createDatabase, eraseExpiredAttachments, eraseTargetedObject, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
const DAY = 86_400_000;
/** A passage of the file as a withdrawn draft or an output of the model keeps it: it names neither the id nor the path of the attachment. */
const PASSAGE = 'il ritardo vale tre volte i millisecondi misurati';
/** The instant every process reads at its start: moving it needs `environment.restart()`. */
const now = new Date('2026-01-02T03:04:05.000Z');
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

describe('FIX2G16: the erasure of an expired attachment: lock order, reads on demand, reads told from ids in the text', () => {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix2g16@example.test', username: 'learner', password: 'a-long-fix2g16-password', birthYear: 1990 });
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

  const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];
  const archive = (projectId: string, attachmentId: string) => client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId });
  const sweepOn = (pool: Pool) => eraseExpiredAttachments(pool, { now: new Date(now.getTime() + 30 * DAY + 1000), restoreWindowDays: 30 });

  /** A pool whose connections run `before` ahead of every statement: it can hold a transaction at a statement until the other one has got somewhere. */
  function observed(before: (sql: string, values: readonly unknown[]) => Promise<void>): Pool {
    const wrap = (target: PoolClient): PoolClient => new Proxy(target, {
      get(connection, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            if (typeof args[0] === 'string') await before(args[0], Array.isArray(args[1]) ? args[1] : []);
            return Reflect.apply(Reflect.get(connection, 'query'), connection, args);
          };
        }
        const value = Reflect.get(connection, property);
        return typeof value === 'function' ? value.bind(connection) : value;
      },
    });
    return new Proxy(database.pool, {
      get(target, property) {
        if (property === 'connect') return async () => wrap(await target.connect());
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  /** A project with an attachment, an archived one that has run out of its window once the clock is moved, and a failed Tutor turn that read it. */
  async function readingProject(topic: string) {
    const projectId = await approvedProject(topic);
    await settledPreparations(projectId);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    return { projectId, sessionId, attachment };
  }

  it('does not deadlock when the sweep of an attachment and the erasure of another project of the account meet on a turn that carries a history label', async () => {
    const { projectId, sessionId, attachment } = await readingProject('Sweep e cancellazione');
    scripts.push([read('allegati/appunti.md')]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    // The turn that read the file also announced a reading of another conversation: the erasure of any project of the account rewrites it.
    const reading = await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 AND confirmed_reads::text LIKE $2', [sessionId, `%${attachment.attachmentId}%`]);
    expect(reading.rows).toHaveLength(1);
    await database.pool.query("UPDATE tutor_turns SET read_sources = read_sources || '[\"storico:Altro progetto\"]'::jsonb WHERE id = $1", [reading.rows[0]!.id]);
    const other = await approvedProject('Progetto da cancellare');
    await archive(projectId, attachment.attachmentId);

    const sweepAtTurns = Promise.withResolvers<void>();
    const eraseAtAccountLock = Promise.withResolvers<void>();
    // The sweep stops once it has the lock of the contents and the project, just before it rewrites the turns; the erasure goes on until it asks for the lock of the account.
    const sweeping = observed(async (sql) => {
      if (!sql.includes("UPDATE tutor_turns SET confirmed_reads = '[]'")) return;
      sweepAtTurns.resolve();
      await Promise.race([eraseAtAccountLock.promise, new Promise((resolve) => setTimeout(resolve, 15_000))]);
    });
    const erasing = observed(async (sql, values) => {
      if (sql.includes('pg_advisory_xact_lock') && String(values[0]).startsWith('mentat.contents.')) eraseAtAccountLock.resolve();
    });
    const sweep = sweepOn(sweeping);
    await sweepAtTurns.promise;
    const erasure = eraseTargetedObject(erasing, { objectType: 'project', objectId: other, now });
    const settled = await Promise.allSettled([sweep, erasure]);
    expect(settled.map((entry) => entry.status === 'rejected' ? String(entry.reason) : entry.status)).toEqual(['fulfilled', 'fulfilled']);
    expect((await attachmentsOf(projectId)).find((entry) => entry.attachmentId === attachment.attachmentId)?.status).toBe('deleted');
    expect((await database.pool.query('SELECT 1 FROM projects WHERE id = $1', [other])).rowCount).toBe(0);
  }, 600_000);

  it('erases what a generator read on demand: the attempts after the one that read the file, whose text names neither its id nor a citation of it', async () => {
    const { projectId, attachment } = await readingProject('Letture del generatore');
    const preparations = await database.pool.query<{ work_id: string }>('SELECT p.work_id FROM exercise_preparations p WHERE p.project_id = $1 AND (SELECT count(*) FROM provider_attempts a WHERE a.exercise_preparation_work_id = p.work_id) >= 2 ORDER BY p.work_id', [projectId]);
    expect(preparations.rows.length).toBeGreaterThanOrEqual(2);
    const [reader, control] = preparations.rows.map((row) => row.work_id) as [string, string];
    expect((await database.pool.query('SELECT 1 FROM exercise_preparations WHERE work_id = $1 AND provenance::text LIKE $2', [reader, `%${attachment.attachmentId}%`])).rowCount).toBe(0);
    const attempts = async (workId: string) => (await database.pool.query<{ id: string; raw_output: unknown }>('SELECT id, raw_output FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId])).rows;
    const [first, ...later] = await attempts(reader);
    // What the worker keeps when a generator reads the attachment: the read, in the output of the attempt that asked for it; then what the next attempt answered, with the passage.
    const result = { path: 'allegati/appunti.md', startLine: 1, endLine: 3, content: NOTE_TEXT, truncated: false, source: { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest: 'a'.repeat(64), derivation: 'original' } };
    await database.pool.query("UPDATE provider_attempts SET raw_output = COALESCE(raw_output, '{}'::jsonb) || $2::jsonb WHERE id = $1", [first!.id, JSON.stringify({ repositoryRead: { name: 'read_file', args: { path: 'allegati/appunti.md' }, result } })]);
    // And the id of what it read, in the provenance (FIX3G16): the attempts do not last, the sweep of another file and retention clear them.
    await database.pool.query("UPDATE exercise_preparations SET provenance = COALESCE(provenance, '{}'::jsonb) || jsonb_build_object('readAttachmentIds', jsonb_build_array($2::text)) WHERE work_id = $1", [reader, attachment.attachmentId]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = to_jsonb($2::text), partial_text = $3 WHERE id = ANY($1::uuid[])', [later.map((entry) => entry.id), `Dal file allegati/appunti.md: ${PASSAGE}`, PASSAGE]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = to_jsonb($2::text) WHERE exercise_preparation_work_id = $1', [control, `Un altro passaggio: ${PASSAGE}`]);
    await archive(projectId, attachment.attachmentId);
    expect((await sweepOn(database.pool)).erased).toEqual([attachment.attachmentId]);
    const left = await attempts(reader);
    expect(left.length).toBeGreaterThan(1);
    expect(left.every((entry) => entry.raw_output === null)).toBe(true);
    expect((await database.pool.query('SELECT count(*)::int AS n FROM provider_attempts WHERE exercise_preparation_work_id = $1 AND partial_text IS NOT NULL', [reader])).rows[0]).toEqual({ n: 0 });
    // A preparation that did not read the file keeps its own outputs.
    const kept = await attempts(control);
    expect(kept.every((entry) => entry.raw_output === `Un altro passaggio: ${PASSAGE}`)).toBe(true);
  }, 900_000);

  it('does not take a search for the id of the file, in another file, for a read of it: the turn keeps its saved action; a search that hit the file is still erased', async () => {
    const { projectId, sessionId, attachment } = await readingProject('Ricerca dell\'identificatore');
    const unrelated = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1', [sessionId])).rows[0]!.id;
    const action = { action: 'explain', args: { conceptId: 'replica', intent: 'Rispondere', presentation: { message: 'Azione salvata.' } } };
    // The Tutor searched the id of the attachment in an active file and found nothing: the label of the search carries the id, the result has no hit.
    await database.pool.query('UPDATE tutor_turns SET confirmed_reads = $2::jsonb WHERE id = $1', [unrelated, JSON.stringify([{ conceptId: `repository:Ricerca ${attachment.attachmentId}`, result: { results: [] } }])]);
    await database.pool.query('UPDATE provider_attempts SET raw_output = $2::jsonb, partial_text = $3 WHERE tutor_turn_id = $1', [unrelated, JSON.stringify(action), 'bozza del turno estraneo']);
    // Another turn whose search hit a line of the file: the hit names the attachment in its source.
    scripts.push([{ name: 'search_code', args: { query: NOTE_MARKER } }]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cerca nel file' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    const searching = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 AND id <> $2 AND confirmed_reads::text LIKE $3', [sessionId, unrelated, `%${attachment.attachmentId}%`])).rows;
    expect(searching).toHaveLength(1);
    await database.pool.query('UPDATE provider_attempts SET partial_text = $2 WHERE tutor_turn_id = $1', [searching[0]!.id, PASSAGE]);
    await archive(projectId, attachment.attachmentId);
    expect((await sweepOn(database.pool)).erased).toEqual([attachment.attachmentId]);

    const kept = await database.pool.query<{ raw_output: unknown; partial_text: string | null }>('SELECT raw_output, partial_text FROM provider_attempts WHERE tutor_turn_id = $1', [unrelated]);
    expect(kept.rows.length).toBeGreaterThan(0);
    expect(kept.rows).toEqual(kept.rows.map(() => ({ raw_output: action, partial_text: 'bozza del turno estraneo' })));
    expect((await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE id = $1', [unrelated])).rows[0]!.confirmed_reads).toHaveLength(1);
    const erased = await database.pool.query<{ partial_text: string | null }>('SELECT partial_text FROM provider_attempts WHERE tutor_turn_id = $1', [searching[0]!.id]);
    expect(erased.rows.length).toBeGreaterThan(0);
    expect(erased.rows.every((row) => row.partial_text === null)).toBe(true);
    expect((await database.pool.query<{ confirmed_reads: unknown[] }>('SELECT confirmed_reads FROM tutor_turns WHERE id = $1', [searching[0]!.id])).rows[0]!.confirmed_reads).toHaveLength(0);
  }, 600_000);
});

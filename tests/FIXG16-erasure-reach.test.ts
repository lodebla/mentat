// FIXG16: what the erasure of an attachment reaches. Technical copies are found by where they came from (the turn that read the file, the preparation whose
// provenance names it), not by what the model happened to write; and the collection of shared contents is serialised per account.
// Harness copied from tests/G16-erasure.test.ts.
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
/** The tables that keep the text of an erased file because they are the learner's history (messages with their citations, shown or retired items, evidences, public events). */
const HISTORY_TABLES = ['exercise_administrations', 'exercise_preparations', 'project_events', 'tutor_entries'];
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

async function closeEasy(projectId: string, exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 30_000 }).toBe('evaluated');
}

async function poolItems(projectId: string): Promise<Map<string, unknown>> {
  const rows = await database.pool.query<{ work_id: string; final_item: unknown }>("SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND status='admitted' ORDER BY work_id", [projectId]);
  return new Map(rows.rows.map((row) => [row.work_id, row.final_item]));
}

describe('FIXG16: the erasure of an expired attachment reaches its technical copies by provenance, and shared contents are collected one transaction at a time', () => {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixg16@example.test', username: 'learner', password: 'a-long-fixg16-password', birthYear: 1990 });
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

  const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];
  const archive = (projectId: string, attachmentId: string) => client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId });
  const sweepOn = (pool: Pool) => eraseExpiredAttachments(pool, { now: new Date(now.getTime() + 30 * DAY + 1000), restoreWindowDays: 30 });

  it('erases the provisional text and the output of a Tutor turn that read the file, whatever they say, and leaves the turns that did not', async () => {
    const projectId = await approvedProject('Tentativi del Tutor');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    // A turn that reads the attachment and then fails: the read stays with it, for the retry.
    scripts.push([read('allegati/appunti.md')]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    const turns = await database.pool.query<{ id: string; reads: boolean }>('SELECT id, confirmed_reads::text LIKE $2 AS reads FROM tutor_turns WHERE session_id = $1', [sessionId, `%${attachment.attachmentId}%`]);
    expect(turns.rows.filter((turn) => turn.reads)).toHaveLength(1);
    // What a withdrawn draft of the model keeps: a passage of the file, in words that name neither its id nor its path.
    await database.pool.query('UPDATE provider_attempts SET partial_text = $2 || id::text, partial_text_at = $3 WHERE tutor_turn_id = ANY($1::uuid[])', [turns.rows.map((turn) => turn.id), PASSAGE, now]);
    await archive(projectId, attachment.attachmentId);
    const attempts = async (reading: boolean) => (await database.pool.query<{ partial_text: string | null }>(
      'SELECT a.partial_text FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id WHERE t.session_id = $1 AND (t.confirmed_reads::text LIKE $2) = $3', [sessionId, `%${attachment.attachmentId}%`, reading])).rows;
    expect((await attempts(true)).length).toBeGreaterThan(0);
    expect((await attempts(true)).every((row) => row.partial_text?.startsWith(PASSAGE))).toBe(true);
    // A turn that did not read it keeps its own drafts: the criterion is the read, not the project.
    await database.pool.query("UPDATE provider_attempts SET partial_text = 'bozza di un altro turno' WHERE tutor_turn_id IN (SELECT id FROM tutor_turns WHERE session_id = $1 AND confirmed_reads::text NOT LIKE $2)", [sessionId, `%${attachment.attachmentId}%`]);

    expect((await sweepOn(database.pool)).erased).toEqual([attachment.attachmentId]);
    expect((await attempts(true)).every((row) => row.partial_text === null)).toBe(true);
    const others = await attempts(false);
    expect(others.length).toBeGreaterThan(0);
    expect(others.every((row) => row.partial_text === 'bozza di un altro turno')).toBe(true);
  }, 600_000);

  it('erases the model outputs of a preparation whose provenance names the file, and keeps those of the preparations that did not use it', async () => {
    const { projectId, attachment } = await citedAttachment('Tentativi dei generatori');
    const preparations = await database.pool.query<{ work_id: string; cites: boolean }>(
      'SELECT work_id, provenance::text LIKE $2 AS cites FROM exercise_preparations WHERE project_id = $1 AND provenance IS NOT NULL', [projectId, `%${attachment.attachmentId}%`]);
    expect(preparations.rows.some((row) => row.cites)).toBe(true);
    expect(preparations.rows.some((row) => !row.cites)).toBe(true);
    // The attempts of every preparation hold a model output that says nothing of where it came from.
    await database.pool.query("UPDATE provider_attempts SET raw_output = to_jsonb('uscita ' || id::text || ' ' || $2::text), partial_text = $2 WHERE exercise_preparation_work_id = ANY($1::uuid[])", [preparations.rows.map((row) => row.work_id), PASSAGE]);
    const held = async (cites: boolean) => (await database.pool.query<{ raw_output: unknown; partial_text: string | null }>(
      'SELECT raw_output, partial_text FROM provider_attempts WHERE exercise_preparation_work_id = ANY($1::uuid[])', [preparations.rows.filter((row) => row.cites === cites).map((row) => row.work_id)])).rows;
    expect((await held(true)).length).toBeGreaterThan(0);
    await archive(projectId, attachment.attachmentId);
    expect((await sweepOn(database.pool)).erased).toEqual([attachment.attachmentId]);
    expect((await held(true)).every((row) => row.raw_output === null && row.partial_text === null)).toBe(true);
    const kept = await held(false);
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((row) => row.raw_output !== null && row.partial_text === PASSAGE)).toBe(true);
  }, 900_000);

  /** A pool whose connections stop before collecting the unreferenced contents until the other transaction has got there too (or a moment has passed). */
  function meeting(): Pool {
    let arrived = 0;
    const together = Promise.withResolvers<void>();
    const wrap = (target: PoolClient): PoolClient => new Proxy(target, {
      get(connection, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            if (typeof args[0] === 'string' && args[0].includes('DELETE FROM repository_contents')) {
              arrived += 1;
              if (arrived === 2) together.resolve();
              await Promise.race([together.promise, new Promise((resolve) => setTimeout(resolve, 2_000))]);
            }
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

  it('does not leave an orphaned shared copy when the last two owners, in two projects of one account, are erased at the same time', async () => {
    const owned: string[] = [];
    for (const topic of ['Proprietario A', 'Proprietario B']) {
      const projectId = await approvedProject(topic);
      const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
      await say(projectId, session.refs.sessionId!, 1, 'Gli stessi appunti', [file('appunti.md', NOTE_TEXT)]);
      owned.push(projectId);
    }
    const [first, second] = owned as [string, string];
    const old = (await attachmentsOf(first))[0]!;
    expect(old.source?.digest).toBe((await attachmentsOf(second))[0]!.source?.digest);
    await archive(first, old.attachmentId);
    const pool = meeting();
    // One sweep erases the expired attachment of the first project; the erasure of the second project removes the other owner of the same bytes.
    const [swept] = await Promise.all([sweepOn(pool), eraseTargetedObject(pool, { objectType: 'project', objectId: second, now })]);
    expect(swept.erased).toEqual([old.attachmentId]);
    const stored = await database.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM repository_contents WHERE digest = $1', [old.source!.digest]);
    const owners = await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM project_attachments WHERE digest = $1 AND status <> 'deleted'", [old.source!.digest]);
    expect(owners.rows[0]!.n).toBe(0);
    expect(stored.rows[0]!.n).toBe(0);
  }, 900_000);

  it('removes the whole chain of summaries that extend one made from the file, and only those', async () => {
    const projectId = await approvedProject('Catena di riassunti');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await attachmentsOf(projectId))[0]!;
    const account = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    const summary = async (text: string, basedOn: string | null, attachments: string[]) => {
      const id = crypto.randomUUID();
      await database.pool.query(
        `INSERT INTO context_summaries (id, account_id, project_id, session_id, kind, text, first_seq, covered_seq, source_entry_ids, based_on_id, attachment_ids, created_at)
         VALUES ($1, $2, $3, NULL, 'chat', $4, 1, 1, '{}', $5, $6::uuid[], $7)`, [id, account, projectId, text, basedOn, attachments, now]);
      return id;
    };
    // One made from the file, two that extend it one after the other (they name no attachment), and an unrelated one that extends nothing.
    const root = await summary('radice', null, [attachment.attachmentId]);
    const child = await summary('figlio', root, []);
    await summary('nipote', child, []);
    const unrelated = await summary('estraneo', null, []);
    await archive(projectId, attachment.attachmentId);
    expect((await sweepOn(database.pool)).erased).toEqual([attachment.attachmentId]);
    const left = (await database.pool.query<{ id: string }>('SELECT id FROM context_summaries WHERE project_id = $1', [projectId])).rows.map((row) => row.id);
    expect(left).toEqual([unrelated]);
  }, 600_000);
});

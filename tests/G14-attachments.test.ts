// G14 public API: active attachments are sources of the whole project (Tutor tools, roadmap, exercise generator and solver),
// verified when cited, embedded with their identity in new pool items, and confined to their project.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
const NEW_MARKER = 'versioneNuova_cc33';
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
/** Topic of each project: its goal carries the topic into every Tutor request of that project (see `study`). */
const topics = new Map<string, string>();
/** Tutor steps scripted per project, keyed by the project's topic tag: a turn of another project never takes them. */
const scripts = new Map<string, ScriptedCall[]>();
/** Every provider request body that reached the Tutor, in order. */
const tutorRequests: string[] = [];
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

const ask = (conceptId: string): ScriptedCall => ({ name: 'ask', args: { conceptId, intent: 'Check understanding', presentation: { message: 'Dove viene applicato il ritardo?' }, response: { kind: 'free_text' } } });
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
/** Level 1 asks with options; level 2 (after a level-1 pass) admits none: the same question becomes a completion to fill in. */
const draftFor = (data: RoleInput, itemId: string): object => {
  const question = data.attachments?.length
    ? { prompt: 'Secondo l’appunto citato, per che fattore si moltiplica il ritardo?', codeRefs: [{ path: data.attachments[0]!.path, startLine: 2, endLine: 2 }] }
    : { prompt: 'Quanto vale il ritardo per ms = 1?' };
  return data.level === 2
    ? { ...common(data, itemId), ...question, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['3'] }] }
    : { ...common(data, itemId), ...question, type: 'multiple_choice', options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }] };
};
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
      const key = [...scripts.keys()].find((candidate) => body.includes(candidate));
      call = (key === undefined ? undefined : scripts.get(key)?.shift()) ?? explain('replica');
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

/** The JSON results the Tutor model received from its read tools, in order, taken from a later request of the same turn. */
function toolResults(body: string): Record<string, unknown>[] {
  const messages = (JSON.parse(body) as { messages: { role: string; content: unknown }[] }).messages;
  return messages.filter((message) => message.role === 'tool').map((message) => {
    const text = typeof message.content === 'string' ? message.content : (message.content as { text?: string }[]).map((part) => part.text ?? '').join('');
    return JSON.parse(text.replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '')) as Record<string, unknown>;
  });
}

const file = (name: string, text: string) => ({ name, contentBase64: Buffer.from(text).toString('base64') });

const topicTag = (projectId: string) => `[${topics.get(projectId)!}]`;
/** Scripts the next Tutor steps of this project, in order. */
function script(projectId: string, ...calls: ScriptedCall[]): void {
  scripts.set(topicTag(projectId), [...(scripts.get(topicTag(projectId)) ?? []), ...calls]);
}
/** The Tutor requests of this project only. */
function tutorRequestsOf(projectId: string): string[] {
  return tutorRequests.filter((body) => body.includes(topicTag(projectId)));
}

async function study(topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: `Read my notes [${topic}]` } });
  topics.set(project.projectId, topic);
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  return project.projectId;
}

/** Sends a message and waits until its Tutor turn closes (one more Tutor entry). */
async function say(projectId: string, sessionId: string, version: number, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const tutorEntries = async () => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !entry.interrupted).length;
  const before = await tutorEntries();
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(tutorEntries, { timeout: 60_000 }).toBe(before + 1);
}

async function lastTurnSources(projectId: string): Promise<string[]> {
  return (await client.getProject(projectId)).conversation?.reads?.at(-1)?.sources ?? [];
}

async function approvedProject(topic: string): Promise<string> {
  const projectId = await study(topic);
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere gli appunti' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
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
  const response = (await client.getExercise(projectId, exerciseId)).item?.type === 'completion'
    ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: '3' }] }
    : { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] };
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function poolItems(projectId: string): Promise<Map<string, unknown>> {
  const rows = await database.pool.query<{ work_id: string; final_item: unknown }>("SELECT work_id, final_item FROM exercise_preparations WHERE project_id=$1 AND status='admitted' ORDER BY work_id", [projectId]);
  return new Map(rows.rows.map((row) => [row.work_id, row.final_item]));
}

/** Every public event of the project, all pages of the history. */
async function wholeHistory(projectId: string): Promise<string> {
  const pages: string[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    pages.push(JSON.stringify(page.events));
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  return pages.join('\n');
}

describe('G14 attachments across the project', () => {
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
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g14-attachments@example.test', username: 'learner', password: 'a-long-g14-attachments-password', birthYear: 1990 });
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

  it('lists, reads and searches attachments without a repository, with the shared limits, and shows every read', async () => {
    const projectId = await study('Attachments without a repository');
    const onA = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    const long = Array.from({ length: 400 }, (_, index) => `riga ${index + 1} marcatore_lungo`).join('\n');
    script(projectId, ask('node-a'));
    await say(projectId, onA.refs.sessionId!, 1, 'I miei file', [file('lungo.txt', long), file('appunti.md', NOTE_TEXT)]);
    const paths = (await client.getProject(projectId)).attachments!.map((attachment) => attachment.logicalPath);
    expect(paths).toEqual(['allegati/lungo.txt', 'allegati/appunti.md']);

    const first = tutorRequestsOf(projectId).length;
    script(projectId, { name: 'list_files', args: { path: 'allegati' } }, read('allegati/lungo.txt'), read('allegati/lungo.txt', { startLine: 300, endLine: 305 }),
      { name: 'search_code', args: { query: 'marcatore_lungo' } }, { name: 'search_code', args: { query: 'riga 39[0-9] marcatore', regex: true, path: 'allegati' } }, ask('node-a'));
    await say(projectId, onA.refs.sessionId!, 1, 'Mostrami tutto');
    expect(tutorRequestsOf(projectId).length - first).toBe(6);
    const results = toolResults(tutorRequestsOf(projectId).at(-1)!);
    expect(results).toHaveLength(5);
    expect(results[0]).toEqual({ entries: ['allegati/appunti.md', 'allegati/lungo.txt'] });
    // Same limits as the repository tools: 300 lines per read, 50 results per search.
    expect(results[1]).toMatchObject({ path: 'allegati/lungo.txt', startLine: 1, endLine: 300, truncated: true });
    expect((results[1]!.content as string).split('\n')).toHaveLength(300);
    expect(results[2]).toMatchObject({ startLine: 300, endLine: 305, truncated: false });
    expect((results[3]!.results as unknown[])).toHaveLength(50);
    expect((results[4]!.results as { path: string; lineNumber: number }[]).map((hit) => hit.lineNumber)).toEqual([390, 391, 392, 393, 394, 395, 396, 397, 398, 399]);
    // Every read is shown to the learner, with the logical path.
    expect(await lastTurnSources(projectId)).toEqual(['repository:Elenco allegati', 'repository:allegati/lungo.txt', 'repository:allegati/lungo.txt', 'repository:Ricerca marcatore_lungo', 'repository:Ricerca riga 39[0-9] marcatore']);
    // A path that is not an attachment is a plain error, not a repository one.
    const missing = tutorRequestsOf(projectId).length;
    script(projectId, read('src/replica.ts'), ask('node-a'));
    await say(projectId, onA.refs.sessionId!, 1, 'E il codice?');
    expect(toolResults(tutorRequestsOf(projectId).at(-1)!)[0]).toEqual({ error: 'File non trovato', path: 'src/replica.ts' });
    expect(tutorRequestsOf(projectId).length - missing).toBe(2);
  }, 240_000);

  it('reads, lists and searches on another node of the same project an attachment sent on one node, without a repository', async () => {
    const projectId = await study('Attachments across nodes');
    const onA = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(projectId, ask('node-a'));
    await say(projectId, onA.refs.sessionId!, 1, 'I miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const logicalPath = (await client.getProject(projectId)).attachments![0]!.logicalPath;

    const onB = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true });
    const first = tutorRequestsOf(projectId).length;
    script(projectId, { name: 'list_files', args: { path: '' } }, read(logicalPath), { name: 'search_code', args: { query: NOTE_MARKER } }, ask('node-b'));
    await say(projectId, onB.refs.sessionId!, 2, 'Cosa dicevano i miei appunti?');
    expect(tutorRequestsOf(projectId).length - first).toBe(4);
    const results = toolResults(tutorRequestsOf(projectId).at(-1)!);
    expect(results[0]).toEqual({ entries: [logicalPath] });
    expect(results[1]).toMatchObject({ path: logicalPath, content: expect.stringContaining(NOTE_MARKER) });
    expect((results[2]!.results as { path: string }[]).map((hit) => hit.path)).toEqual([logicalPath]);
    // Each read is shown to the learner.
    const sources = await lastTurnSources(projectId);
    expect(sources).toHaveLength(3);
    expect(sources).toContain(`repository:${logicalPath}`);
  }, 240_000);

  it('keeps the five-read limit with attachments only, and the repository budget only with a repository', async () => {
    const attachmentsOnly = await study('Five reads');
    const session = await client.activateSession(attachmentsOnly, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(attachmentsOnly, ask('node-a'));
    await say(attachmentsOnly, session.refs.sessionId!, 1, 'Appunti', [file('appunti.md', NOTE_TEXT)]);
    const start = tutorRequestsOf(attachmentsOnly).length;
    script(attachmentsOnly, ...[1, 1, 2, 2, 3, 3].map((startLine) => read('allegati/appunti.md', { startLine })), ask('node-a'));
    await say(attachmentsOnly, session.refs.sessionId!, 1, 'Leggi tutto');
    // Five reads run; the sixth is refused before it runs and the Tutor has to close the turn.
    expect(tutorRequestsOf(attachmentsOnly).length - start).toBe(7);
    expect(await lastTurnSources(attachmentsOnly)).toHaveLength(5);

    const withRepository = await study('Fifteen reads');
    await client.importRepository(withRepository, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(withRepository)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    const repoSession = await client.activateSession(withRepository, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(withRepository, ask('node-a'));
    await say(withRepository, repoSession.refs.sessionId!, 1, 'Appunti e codice', [file('appunti.md', NOTE_TEXT)]);
    const both = tutorRequestsOf(withRepository).length;
    script(withRepository, { name: 'list_files', args: { path: '' } }, read('allegati/appunti.md'), read('src/replica.ts'), { name: 'search_code', args: { query: 'ms * ' } },
      read('allegati/appunti.md', { startLine: 2 }), read('src/replica.ts', { startLine: 2 }), ask('node-a'));
    await say(withRepository, repoSession.refs.sessionId!, 1, 'Confronta');
    // Six reads are fine with a repository (budget 15), and attachments and copy are read side by side.
    expect(tutorRequestsOf(withRepository).length - both).toBe(7);
    expect(await lastTurnSources(withRepository)).toHaveLength(6);
    const results = toolResults(tutorRequestsOf(withRepository).at(-1)!);
    expect((results[0]!.entries as string[]).sort()).toEqual(['README.md', 'allegati/appunti.md', 'src/replica.ts']);
    expect(results[1]).toMatchObject({ path: 'allegati/appunti.md', content: expect.stringContaining(NOTE_MARKER) });
    expect(results[2]).toMatchObject({ path: 'src/replica.ts', content: expect.stringContaining(REPO_MARKER) });
    expect((results[3]!.results as { path: string }[]).map((hit) => hit.path).sort()).toEqual(['allegati/appunti.md', 'src/replica.ts']);
  }, 300_000);

  it('verifies a cited attachment passage with its source and lines before the message is published', async () => {
    const projectId = await study('Attachment citations');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(projectId, ask('node-a'));
    await say(projectId, session.refs.sessionId!, 1, 'Appunti', [file('appunti.md', `\uFEFF${NOTE_TEXT.replaceAll('\n', '\r\n')}`)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const start = tutorRequestsOf(projectId).length;
    // First a line that the attachment does not have, then the right one.
    script(projectId, explain('node-a', { message: 'Guarda la nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 40, endLine: 41 }] }),
      explain('node-a', { message: 'Guarda la riga della nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] }));
    await say(projectId, session.refs.sessionId!, 1, 'Dove è scritto?');
    expect(tutorRequestsOf(projectId).length - start).toBe(2);
    const published = ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && entry.action === 'explain');
    expect(published).toHaveLength(1);
    expect(published[0]!.text).toContain('Guarda la riga della nota.');
    expect(published[0]!.citations).toEqual([{
      path: 'allegati/appunti.md', kind: 'file', startLine: 2, endLine: 2, content: `il ritardo vale ms * 3 (${NOTE_MARKER})`,
      source: { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest: createHash('sha256').update(`\uFEFF${NOTE_TEXT.replaceAll('\n', '\r\n')}`).digest('hex'), derivation: 'quoted_passage' },
    }]);
    expect(attachment.source!.digest).toBe(published[0]!.citations![0]!.source!.digest);
  }, 240_000);

  it('confines attachments to their own project: tools, history and content endpoint', async () => {
    const owner = await study('Attachment owner');
    const ownerSession = await client.activateSession(owner, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(owner, ask('node-a'));
    await say(owner, ownerSession.refs.sessionId!, 1, 'Appunti del primo', [file('appunti.md', 'contenutoDelPrimo_3c9d\n')]);
    const ownerAttachment = (await client.getProject(owner)).attachments![0]!;

    // A project without attachments has no read tools: the call is refused and nothing of the other project is returned.
    const bare = await study('Without sources');
    const bareSession = await client.activateSession(bare, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    const start = tutorRequestsOf(bare).length;
    script(bare, read('allegati/appunti.md'), { name: 'search_code', args: { query: 'DelPrimo_3c9d' } }, ask('node-a'));
    await client.sendTutorMessage(bare, { commandId: newCommandId(), sessionId: bareSession.refs.sessionId!, expectedActivationVersion: 1, text: 'Leggi gli appunti' });
    await expect.poll(() => tutorRequestsOf(bare).length - start, { timeout: 60_000 }).toBe(3);
    expect(tutorRequestsOf(bare).slice(start).join('\n')).not.toContain('contenutoDelPrimo_3c9d');

    // A project with its own attachment of the same logical path reads only its own text.
    const second = await study('Second owner');
    const secondSession = await client.activateSession(second, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(second, ask('node-a'));
    await say(second, secondSession.refs.sessionId!, 1, 'Appunti del secondo', [file('appunti.md', 'contenutoDelSecondo_a4f1\n')]);
    const next = tutorRequestsOf(second).length;
    script(second, read('allegati/appunti.md'), { name: 'search_code', args: { query: 'DelPrimo_3c9d' } }, { name: 'list_files', args: { path: '' } }, ask('node-a'));
    await say(second, secondSession.refs.sessionId!, 1, 'Leggi');
    expect(tutorRequestsOf(second).length - next).toBe(4);
    const results = toolResults(tutorRequestsOf(second).at(-1)!);
    expect(results[0]).toMatchObject({ path: 'allegati/appunti.md', content: 'contenutoDelSecondo_a4f1\n' });
    expect(results[1]).toEqual({ results: [] });
    expect(results[2]).toEqual({ entries: ['allegati/appunti.md'] });
    expect(tutorRequestsOf(second).slice(next).join('\n')).not.toContain('contenutoDelPrimo_3c9d');
    expect(JSON.stringify(await client.getProject(second))).not.toContain('contenutoDelPrimo_3c9d');
    expect(JSON.stringify(await client.getProject(bare))).not.toContain('contenutoDelPrimo_3c9d');
    const history = await fetch(`${environment.baseUrl}/api/projects/${second}/events/history`, { headers: { cookie } });
    expect(await history.text()).not.toContain('contenutoDelPrimo_3c9d');
    const stolen = await fetch(`${environment.baseUrl}/api/projects/${second}/attachments/${ownerAttachment.attachmentId}/content`, { headers: { cookie } });
    expect(stolen.status).toBe(404);

    // Only active attachments are read: an archived one disappears from the tools of its own project.
    await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [ownerAttachment.attachmentId]);
    const archived = tutorRequestsOf(owner).length;
    script(owner, read('allegati/appunti.md'), ask('node-a'));
    await client.sendTutorMessage(owner, { commandId: newCommandId(), sessionId: ownerSession.refs.sessionId!, expectedActivationVersion: 1, text: 'Rileggi' });
    await expect.poll(() => tutorRequestsOf(owner).length - archived, { timeout: 60_000 }).toBe(2);
    expect(tutorRequestsOf(owner).slice(archived).join('\n')).not.toContain('contenutoDelPrimo_3c9d');
  }, 300_000);

  it('gives the roadmap generator, exercise generator and solver only the active attachments, and embeds verified passages in new items only', async () => {
    const mark = roleRequests.length;
    const projectId = await approvedProject('Attachments for the generators');
    const initial = await settledPreparations(projectId);
    expect(initial.some((entry) => entry.status === 'admitted')).toBe(true);
    // Before any attachment nobody is offered the read tools or sees a listing.
    const beforeRoles = roleRequests.slice(mark);
    expect(beforeRoles.length).toBeGreaterThan(0);
    expect(beforeRoles.every((request) => !request.readTools && !request.body.includes('allegati/'))).toBe(true);

    // An item prepared earlier is administered and answered; the attachment arrives afterwards.
    const firstId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const firstItem = (await client.getExercise(projectId, firstId)).item;
    expect(firstItem?.codeExcerpts).toBeUndefined();
    await closeEasy(projectId, firstId);
    // The level-1 pass moves the target to level 2, whose band starts over from the pool the approval prepared; an easy pass there asks the harder band.
    await closeEasy(projectId, await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' }));
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica', newChat: true });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    expect(attachment.logicalPath).toBe('allegati/appunti.md');
    // The pool as it is once the attachment exists and every preparation started before it has settled: what is admitted
    // later was prepared with the attachment, what is here must stay as it is.
    const preparedCount = (await settledPreparations(projectId)).length;
    const preparedBefore = await poolItems(projectId);

    // A new generation (harder band after an easy pass) reads the attachment: generator and solver both do.
    const afterMark = roleRequests.length;
    const secondId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const settled = await settledPreparations(projectId, preparedCount + 1);
    const created = settled.filter((entry) => !preparedBefore.has(entry.workId));
    expect(created.some((entry) => entry.status === 'admitted')).toBe(true);
    const afterRoles = roleRequests.slice(afterMark);
    for (const role of ['generator', 'solver']) {
      const requests = afterRoles.filter((request) => request.role === role);
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.every((request) => request.readTools)).toBe(true);
      expect(requests.some((request) => userInput((JSON.parse(request.body) as { messages: { role: string; content: unknown }[] }).messages).attachments?.[0]?.path === 'allegati/appunti.md')).toBe(true);
    }
    // The solver's read of the listing and the generator's read of the file reached their next request, within the same attempt.
    expect(afterRoles.filter((request) => request.role === 'generator').some((request) => request.body.includes(NOTE_MARKER))).toBe(true);
    expect(afterRoles.filter((request) => request.role === 'solver').some((request) => request.body.includes('repositoryReads'))).toBe(true);
    // The decision of the generator is not a reading step.
    expect(afterRoles.filter((request) => request.role === 'decision').every((request) => !request.readTools)).toBe(true);

    // The new item embeds the verified passage with the identity of its source; no repository snapshot is claimed.
    const after = await poolItems(projectId);
    const fresh = [...after].filter(([workId]) => !preparedBefore.has(workId)).map(([, item]) => item as { codeExcerpts?: unknown; snapshotId?: string; codeRefs?: unknown });
    expect(fresh.length).toBeGreaterThan(0);
    expect(fresh.filter((item) => item.codeExcerpts !== undefined)).toHaveLength(fresh.length);
    const digest = createHash('sha256').update(NOTE_TEXT).digest('hex');
    for (const item of fresh) {
      expect(item.snapshotId).toBeUndefined();
      expect(item.codeRefs).toEqual([{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }]);
      expect(item.codeExcerpts).toEqual([{ path: 'allegati/appunti.md', startLine: 2, endLine: 2, content: `il ritardo vale ms * 3 (${NOTE_MARKER})`,
        source: { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest, derivation: 'quoted_passage' } }]);
    }
    // Items prepared before the attachment are byte-for-byte what they were.
    for (const [workId, item] of preparedBefore) expect(after.get(workId)).toEqual(item);
    expect((await client.getExercise(projectId, firstId)).item).toEqual(firstItem);
    expect((await client.getExercise(projectId, secondId)).item?.codeExcerpts).toBeUndefined();

    // The learner is shown the passage and the source of the new item, which is self-contained.
    await closeEasy(projectId, secondId);
    const thirdId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const thirdItem = (await client.getExercise(projectId, thirdId)).item;
    expect(thirdItem?.codeExcerpts).toEqual([{ path: 'allegati/appunti.md', startLine: 2, endLine: 2, content: `il ritardo vale ms * 3 (${NOTE_MARKER})`,
      source: { sourceKind: 'attachment', attachmentId: attachment.attachmentId, digest, derivation: 'quoted_passage' } }]);
    expect(thirdItem?.snapshotId).toBeUndefined();

    // The roadmap generator reads the attachment too (a patch request cites it and the citation is verified).
    const patchMark = roleRequests.length;
    const before = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Aggiungi il ritardo' });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('proposed');
    const patchRequests = roleRequests.slice(patchMark).filter((request) => request.role === 'patch');
    expect(patchRequests.length).toBeGreaterThanOrEqual(2);
    expect(patchRequests.every((request) => request.readTools)).toBe(true);
    expect(patchRequests.some((request) => request.body.includes(NOTE_MARKER))).toBe(true);
    const patch = (await client.getProject(projectId)).roadmapPatch!;
    expect(patch.issues.filter((issue) => issue.severity === 'blocking')).toEqual([]);
    expect(JSON.stringify(patch.preview)).toContain('allegati/appunti.md');

    // Once the attachment is no longer active, the roadmap generator is offered nothing and sees nothing.
    await database.pool.query("UPDATE project_attachments SET status='archived' WHERE id=$1", [attachment.attachmentId]);
    const archivedMark = roleRequests.length;
    const current = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: current.roadmap!.version, expectedPatchVersion: current.roadmapPatch!.version, request: 'Rivedi senza appunti' });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.version, { timeout: 60_000 }).toBe(current.roadmapPatch!.version + 1);
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('proposed');
    const archivedRequests = roleRequests.slice(archivedMark).filter((request) => request.role === 'patch');
    expect(archivedRequests.length).toBeGreaterThan(0);
    // The earlier patch may name the path in its history, but no listing, no tool and no text of the archived file reach the generator.
    expect(archivedRequests.every((request) => !request.readTools && userInput((JSON.parse(request.body) as { messages: { role: string; content: unknown }[] }).messages).attachments === undefined && !request.body.includes(NOTE_MARKER))).toBe(true);
  }, 600_000);

  it('erasing the source session removes the passages other sessions cited from its attachment: snapshot, history and the next Tutor request', async () => {
    const projectId = await study('Erase a cited attachment');
    const source = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(projectId, ask('node-a'));
    await say(projectId, source.refs.sessionId!, 1, 'Appunti riservati', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    // Another session of another node cites the passage: the citation holds its text and the source identity.
    const citing = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', newChat: true });
    script(projectId, explain('node-b', { message: 'Guarda la riga della nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] }));
    await say(projectId, citing.refs.sessionId!, 2, 'Dove è scritto?');
    const cited = (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').at(-1);
    expect(cited?.citations).toMatchObject([{ content: expect.stringContaining(NOTE_MARKER), source: { attachmentId: attachment.attachmentId } }]);

    await environment.runCli(['erase', '--session', source.refs.sessionId!]);

    const leaks = [NOTE_MARKER, attachment.attachmentId, attachment.source!.digest, 'allegati/appunti.md'];
    const current = await client.getProject(projectId);
    const published = JSON.stringify(current) + await wholeHistory(projectId);
    for (const forbidden of leaks) expect(published).not.toContain(forbidden);
    // The citing session and its message survive; only the passage that came from the erased file is gone.
    expect(current.conversation?.entries.filter((entry) => entry.author === 'tutor').at(-1)).toMatchObject({ text: 'Guarda la riga della nota.' });
    expect(current.conversation?.entries.at(-1)?.citations).toBeUndefined();
    expect(current.hadAttachments).toBe(true);
    const stored = await database.pool.query<{ found: boolean }>(
      `SELECT (SELECT count(*) FROM tutor_entries WHERE project_id=$1 AND (citations::text LIKE '%' || $2 || '%' OR citations::text LIKE '%' || $3 || '%'))
            + (SELECT count(*) FROM static_artifacts WHERE project_id=$1 AND citations::text LIKE '%' || $2 || '%') > 0 AS found`,
      [projectId, attachment.attachmentId, NOTE_MARKER]);
    expect(stored.rows[0]!.found).toBe(false);
    // The next request to the provider for the surviving session carries nothing of the erased file.
    const before = tutorRequestsOf(projectId).length;
    script(projectId, explain('node-b'));
    await say(projectId, citing.refs.sessionId!, current.focus.activationVersion, 'E adesso?');
    expect(tutorRequestsOf(projectId).length).toBeGreaterThan(before);
    for (const request of tutorRequestsOf(projectId).slice(before)) for (const forbidden of leaks) expect(request).not.toContain(forbidden);
  }, 300_000);

  it('erasing the source session removes pool items, administered exercises and generator reads that came from its attachment', async () => {
    const projectId = await approvedProject('Erase an attachment used by the generators');
    await settledPreparations(projectId);
    const firstId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await closeEasy(projectId, firstId);
    // The level-1 pass moves the target to level 2, whose band starts over from the pool the approval prepared; an easy pass there asks the harder band.
    await closeEasy(projectId, await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' }));
    const source = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica', newChat: true });
    await say(projectId, source.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    // The generators run for another session of the project, opened afterwards, once the attachment exists.
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'replica', newChat: true });
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const preparedCount = (await settledPreparations(projectId)).length;
    // New generations read and cite the attachment; one of their items is administered to the learner.
    const secondId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await settledPreparations(projectId, preparedCount + 1);
    await closeEasy(projectId, secondId);
    const thirdId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    expect((await client.getExercise(projectId, thirdId)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    const derived = async (text: string) => (await database.pool.query<{ source: string; found: number }>(
      `SELECT 'preparations' AS source, count(*)::int AS found FROM exercise_preparations WHERE project_id=$1
         AND (coalesce(draft::text,'') || coalesce(solver_input::text,'') || coalesce(decision::text,'') || coalesce(final_item::text,'')) LIKE '%' || $2 || '%'
       UNION ALL SELECT 'administrations', count(*)::int FROM exercise_administrations WHERE project_id=$1 AND item::text LIKE '%' || $2 || '%'
       UNION ALL SELECT 'attempts', count(*)::int FROM provider_attempts a JOIN exercise_preparations p ON p.work_id=a.exercise_preparation_work_id WHERE p.project_id=$1 AND a.raw_output::text LIKE '%' || $2 || '%'`,
      [projectId, text])).rows;
    expect((await derived(attachment.attachmentId)).filter((row) => row.source !== 'attempts').every((row) => row.found > 0)).toBe(true);
    expect((await derived(NOTE_MARKER)).find((row) => row.source === 'attempts')!.found).toBeGreaterThan(0);

    await environment.runCli(['erase', '--session', source.refs.sessionId!]);

    const leaks = [NOTE_MARKER, attachment.attachmentId, attachment.source!.digest, 'allegati/appunti.md'];
    for (const text of [attachment.attachmentId, NOTE_MARKER, 'allegati/appunti.md']) expect((await derived(text)).filter((row) => row.found > 0)).toEqual([]);
    const published = JSON.stringify(await client.getProject(projectId)) + await wholeHistory(projectId);
    for (const forbidden of leaks) expect(published).not.toContain(forbidden);
    await expect(client.getExercise(projectId, thirdId)).rejects.toMatchObject({ status: 404 });
    // What the learner did before the attachment existed is untouched.
    expect((await client.getExercise(projectId, firstId)).phase).toBe('evaluated');
  }, 600_000);

  it('lets an attachment win in search as it does in listing and reading, without duplicating a path the repository also has', async () => {
    const projectId = await study('Search precedence');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:collisions' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(projectId, ask('node-a'));
    await say(projectId, session.refs.sessionId!, 1, 'Il mio appunto', [file('appunti.md', `# Mio\n${NEW_MARKER}\n${SHARED_MARKER} nell’allegato\n`)]);
    const search = (query: string, regex = false): ScriptedCall => ({ name: 'search_code', args: { query, ...(regex ? { regex: true } : {}) } });
    script(projectId, read('allegati/appunti.md'), { name: 'list_files', args: { path: 'allegati' } }, search(OLD_MARKER), search('versione(Vecchia|Nuova)_', true), search(SHARED_MARKER), ask('node-a'));
    await say(projectId, session.refs.sessionId!, 1, 'Cerca nei miei file');
    const results = toolResults(tutorRequestsOf(projectId).at(-1)!);
    // Reads and search hits of an attachment say where they came from (FIX3E17: a read kept for a retry is recognised by it).
    const ATTACHMENT_SOURCE = { sourceKind: 'attachment', attachmentId: expect.any(String), digest: expect.any(String), derivation: 'original' };
    expect(results[0]).toMatchObject({ path: 'allegati/appunti.md', content: expect.stringContaining(NEW_MARKER), source: ATTACHMENT_SOURCE });
    expect(results[1]).toEqual({ entries: ['allegati/appunti.md', 'allegati/esempi/demo.ts'] });
    // The shadowed repository text is not offered as if it were at that path.
    expect(results[2]).toEqual({ results: [] });
    expect(results[3]).toEqual({ results: [{ path: 'allegati/appunti.md', line: NEW_MARKER, lineNumber: 2, source: ATTACHMENT_SOURCE }] });
    expect(results[4]).toEqual({ results: [{ path: 'allegati/appunti.md', line: `${SHARED_MARKER} nell’allegato`, lineNumber: 3, source: ATTACHMENT_SOURCE }] });
  }, 240_000);

  it('keeps a repository folder under allegati/ a repository folder when it is cited: its own path and snapshot', async () => {
    const projectId = await study('Repository folder under allegati');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:collisions' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a', newChat: true });
    script(projectId, explain('node-a', { message: 'Guarda gli esempi.', codeRefs: [{ path: 'allegati/esempi' }] }));
    await say(projectId, session.refs.sessionId!, 1, 'Dove sono gli esempi?');
    const cited = (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').at(-1);
    expect(cited?.citations).toEqual([{ path: 'allegati/esempi', kind: 'directory', snapshotId: expect.any(String) }]);
  }, 240_000);
});

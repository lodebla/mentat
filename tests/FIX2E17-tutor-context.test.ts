// FIX2E17: the residue of the FIXE17 review. An archived source reaches the Tutor no more through the nested citations of a steps block
// nor through the fact of an exercise returning to the Tutor; the history keeps the excerpt. Harness copied from tests/FIXE17-archive.test.ts.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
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
/** While set, the exercise generator's decision is «hold»: a replacement ends held, waiting for a retry. */
let holdDecisions = false;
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
      call = { name: 'submit_exercise_decision', args: holdDecisions ? { decision: 'hold', rationale: 'Ambiguo.', unresolvedSubstantialIssue: true, item: data.draft ?? {} } : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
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

describe('FIX2E17: an archived source reaches the Tutor through no structured entry of the context', () => {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix2e17@example.test', username: 'learner', password: 'a-long-fix2e17-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'fix2e17@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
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

  const archive = (projectId: string, attachmentId: string) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/archive_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId }),
  });

  it('a passage cited only inside a step of a steps block stays in the history and is not handed to the Tutor again', async () => {
    const projectId = await approvedProject('Citazioni nei passi');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    scripts.push([{ name: 'artifact', args: { conceptId: 'replica', intent: 'Spiegare', presentation: { message: 'Seguiamo la nota passo per passo.' }, artifact: { type: 'steps', steps: [
      { text: 'Leggi la riga dell’appunto.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] }, { text: 'Ora applicala.' }] } } }]);
    await say(projectId, sessionId, 1, 'Spiegami la nota a passi');
    const published = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === 'Seguiamo la nota passo per passo.');
    // The marker lives only in the citation of the first step: not in the message, not in a top-level citation.
    expect(JSON.stringify(published?.artifacts)).toContain(NOTE_MARKER);
    expect(JSON.stringify({ ...published, artifacts: undefined })).not.toContain(NOTE_MARKER);
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);

    const mark = tutorRequests.length;
    scripts.push([explain('replica')]);
    await say(projectId, sessionId, 1, 'Andiamo avanti');
    const later = tutorRequests.slice(mark);
    expect(later.length).toBeGreaterThan(0);
    for (const request of later) expect(request).not.toContain(NOTE_MARKER);
    // The log is untouched: the learner still reads the passage in the chat.
    expect(JSON.stringify((await client.getProject(projectId)).conversation?.entries)).toContain(NOTE_MARKER);
  }, 600_000);

  it('an exercise opened before the archive and completed after it returns to the Tutor without the excerpt', async () => {
    const projectId = await approvedProject('Ritorno di una prova aperta');
    const initial = await settledPreparations(projectId);
    const first = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await closeEasy(projectId, first.refs.exerciseId!);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const second = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await settledPreparations(projectId, initial.length + 1);
    await closeEasy(projectId, second.refs.exerciseId!);
    // The Tutor administers this one (only an exercise the Tutor administered returns to it).
    scripts.push([{ name: 'exercise', args: { conceptId: 'replica', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
    await say(projectId, sessionId, 1, 'Mettimi alla prova');
    const open = ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'awaiting_answer');
    expect(open).toHaveLength(1);
    const exerciseId = open[0]!.exerciseId;
    expect((await client.getExercise(projectId, exerciseId)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);

    const mark = tutorRequests.length;
    scripts.push([explain('replica')]);
    await closeEasy(projectId, exerciseId);
    await expect.poll(() => tutorRequests.length, { timeout: 60_000 }).toBeGreaterThan(mark);
    const later = tutorRequests.slice(mark);
    expect(later.some((request) => request.includes('esito_esercizio'))).toBe(true);
    for (const request of later) expect(request).not.toContain(NOTE_MARKER);
    // The history keeps the excerpt: the completed exercise still shows what it was built on.
    expect(JSON.stringify((await client.getExercise(projectId, exerciseId)).item?.codeExcerpts)).toContain(NOTE_MARKER);
  }, 600_000);

  it('a read kept from an attempt that failed is not reused with the excerpt after the archive', async () => {
    const projectId = await approvedProject('Letture conservate');
    const initial = await settledPreparations(projectId);
    const first = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await closeEasy(projectId, first.refs.exerciseId!);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const second = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await settledPreparations(projectId, initial.length + 1);
    await closeEasy(projectId, second.refs.exerciseId!);
    const cited = (await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 })).refs.exerciseId!;
    expect((await client.getExercise(projectId, cited)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    await closeEasy(projectId, cited);

    // The Tutor reads the node (its recent evidence carries the excerpt: the source is still active), then the provider fails twice.
    scripts.push([{ name: 'read_node', args: { conceptId: 'replica' } }]);
    tutorOutages = 2;
    const sentAt = tutorRequests.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi il nodo e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    expect(tutorRequests.slice(sentAt).filter((request) => request.includes('confirmedReads'))).not.toHaveLength(0);
    expect((await database.pool.query("SELECT 1 FROM tutor_turns WHERE session_id=$1 AND confirmed_reads::text LIKE $2", [sessionId, `%${NOTE_MARKER}%`])).rowCount).toBe(1);

    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    const mark = tutorRequests.length;
    scripts.push([explain('replica')]);
    await client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).not.toBe('failed');
    await expect.poll(() => tutorRequests.length, { timeout: 60_000 }).toBeGreaterThan(mark);
    const later = tutorRequests.slice(mark);
    expect(later.some((request) => request.includes('confirmedReads'))).toBe(true);
    for (const request of later) expect(request).not.toContain(NOTE_MARKER);
  }, 600_000);
});

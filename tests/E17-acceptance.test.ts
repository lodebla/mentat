// Acceptance tests written by the orchestrator BEFORE the implementation of E17.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/E17.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Harness copied from tests/G14-attachments.test.ts. Unknown at writing time, to be adapted:
// - the public archive command for an attachment does not exist yet (G15, which completes archive/restore, is blocked by E17):
//   here `POST /api/projects/:id/commands/archive_attachment` with `{ commandId, attachmentId }`;
// - the impact preview for «N esercizi basati su questo file verranno sostituiti…»: here
//   `GET /api/projects/:id/attachments/:attachmentId/archive-impact` returning `{ replacedExercises: number, ... }`,
//   which also names the open exercise that will complete on the passages it already shows.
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
const scripts: ScriptedCall[][] = [];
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

describe('E17 acceptance: archiving an attachment retires and replaces the items citing it, without losing history', () => {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e17@example.test', username: 'learner', password: 'a-long-e17-password', birthYear: 1990 });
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

  const impact = async (projectId: string, attachmentId: string) => {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/attachments/${attachmentId}/archive-impact`);
    expect(response.status).toBe(200);
    return await response.json() as { replacedExercises: number; openExercises: string[] };
  };
  const archive = (projectId: string, attachmentId: string) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/archive_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId }),
  });

  it('announces the count, retires every citing item as source_archived and replaces it without the archived content', async () => {
    const { projectId, attachment, opened, citing, answeredBefore } = await citedAttachment('Archiviare una fonte');
    expect(citing.length).toBeGreaterThan(0);
    const preview = await impact(projectId, attachment.attachmentId);
    // Only the items still in the pool are replaced: the open exercise completes on what it shows.
    expect(preview.replacedExercises).toBeGreaterThan(0);
    expect(JSON.stringify(preview)).toContain(opened);

    const mark = roleRequests.length;
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.filter((entry) => entry.retirement?.reason === 'source_archived').length ?? 0, { timeout: 60_000 }).toBe(preview.replacedExercises);
    const after = await settledPreparations(projectId);
    expect((await client.getProject(projectId)).attachments?.find((entry) => entry.attachmentId === attachment.attachmentId)?.status).toBe('archived');
    const replacedIds = after.filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    for (const itemId of replacedIds) expect(after.some((entry) => entry.replacesItemId === itemId)).toBe(true);

    // The replacements received neither the retired item nor the archived passage, and nothing read the archived source.
    const later = roleRequests.slice(mark);
    expect(later.some((request) => request.role === 'generator')).toBe(true);
    for (const request of later) {
      expect(request.body).not.toContain(NOTE_MARKER);
      expect(request.body).not.toContain('allegati/appunti.md');
      expect(userInput((JSON.parse(request.body) as { messages: { role: string; content: unknown }[] }).messages).attachments).toBeUndefined();
    }
    // A new administration never cites the archived source.
    const fresh = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 }).catch(() => null);
    if (fresh?.refs.exerciseId && fresh.refs.exerciseId !== opened) expect(JSON.stringify(await client.getExercise(projectId, fresh.refs.exerciseId))).not.toContain(attachment.attachmentId);

    // History stays: what was answered before is still evaluated.
    expect((await client.getExercise(projectId, answeredBefore)).phase).toBe('evaluated');
    expect(await wholeHistory(projectId)).toContain('source_archived');
  }, 600_000);

  it('lets the exercise open at archive time be answered and evaluated on the passages it already shows', async () => {
    const { projectId, attachment, opened } = await citedAttachment('Esercizio aperto durante l’archiviazione');
    const shown = (await client.getExercise(projectId, opened)).item?.codeExcerpts;
    const mark = roleRequests.length;
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);

    await closeEasy(projectId, opened);
    const evaluated = await client.getExercise(projectId, opened);
    // No technical failure, no lost answer, and the passage shown is the one it is evaluated on.
    expect(evaluated).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'pass' } });
    expect(evaluated.item?.codeExcerpts).toEqual(shown);
    expect(JSON.stringify(evaluated.item?.codeExcerpts)).toContain(NOTE_MARKER);
    for (const request of roleRequests.slice(mark)) expect(request.body).not.toContain(NOTE_MARKER);
  }, 600_000);

  it('evaluates on the passages already shown an answer given before the archive and not yet evaluated, without losing it', async () => {
    const { projectId, attachment, opened } = await citedAttachment('Archiviazione con valutazione in attesa');
    const shown = (await client.getExercise(projectId, opened)).item?.codeExcerpts;
    // The answer is in; its evaluation starts when the difficulty is closed, so the archive lands in between.
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: opened, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    expect((await client.getExercise(projectId, opened)).phase).toBe('difficulty_pending');
    expect(await impact(projectId, attachment.attachmentId)).toMatchObject({ openExercises: [opened] });
    const mark = roleRequests.length;
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: opened, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, opened)).phase, { timeout: 30_000 }).toBe('evaluated');
    const evaluated = await client.getExercise(projectId, opened);
    expect(evaluated).toMatchObject({ evidence: { outcome: 'pass' }, answer: { kind: 'answer', response: { selectedOptionIds: ['o1'] } } });
    expect(evaluated.item?.codeExcerpts).toEqual(shown);
    expect(await wholeHistory(projectId)).not.toContain('exercise_evaluation_failed');
    for (const request of roleRequests.slice(mark)) expect(request.body).not.toContain(NOTE_MARKER);
  }, 600_000);

  it('does not reinstate retired items when the source comes back, and answers an item of the pool that never cites it', async () => {
    const { projectId, attachment, opened, citing } = await citedAttachment('Il ripristino non reintegra');
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    await closeEasy(projectId, opened);
    const settled = await settledPreparations(projectId);
    const retired = settled.filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    expect([...citing].sort()).toEqual(retired.filter((itemId): itemId is string => itemId !== null && citing.includes(itemId)).sort());
    // G15 will restore the file; here the row is put back by hand: nothing else may change.
    await database.pool.query("UPDATE project_attachments SET status = 'active', archived_at = NULL WHERE id = $1", [attachment.attachmentId]);
    const stillRetired = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    expect(stillRetired.sort()).toEqual(retired.sort());
    const next = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const item = (await client.getExercise(projectId, next.refs.exerciseId!)).item!;
    expect(citing).not.toContain(item.itemId);
    expect(retired).not.toContain(item.itemId);
  }, 600_000);

  it('previews and archives with the public contract: unknown or foreign attachments are not found, a repeated command replays, a second archive conflicts and the Tutor cannot read the file any more', async () => {
    const projectId = await approvedProject('Contratto dell’archiviazione');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    expect(await impact(projectId, attachment.attachmentId)).toMatchObject({ attachmentId: attachment.attachmentId, status: 'active' });
    expect(await client.getAttachmentArchiveImpact(projectId, attachment.attachmentId)).toMatchObject({ replacedExercises: expect.any(Number), openExercises: [], notice: expect.stringContaining('storico') });

    const unknown = crypto.randomUUID();
    expect((await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/attachments/${unknown}/archive-impact`)).status).toBe(404);
    expect((await archive(projectId, unknown)).status).toBe(404);
    const created = await client.createAccount({ email: 'e17-other@example.test', password: 'a-long-e17-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: created.email, password: 'a-long-e17-other-password' }) });
    const foreign = { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
    expect((await fetch(`${environment.baseUrl}/api/projects/${projectId}/attachments/${attachment.attachmentId}/archive-impact`, { headers: foreign })).status).toBe(404);
    expect((await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/archive_attachment`, { method: 'POST', headers: { ...foreign, 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId: attachment.attachmentId }) })).status).toBe(404);
    expect((await client.getProject(projectId)).attachments![0]!.status).toBe('active');

    const commandId = newCommandId();
    const body = JSON.stringify({ commandId, attachmentId: attachment.attachmentId });
    const post = (text: string) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/archive_attachment`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
    const first = await post(body);
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(await (await post(body)).json()).toEqual(receipt);
    const again = await archive(projectId, attachment.attachmentId);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ conflictType: 'attachment_already_archived' });
    expect((await post(JSON.stringify({ commandId, attachmentId: unknown }))).status).toBe(409);
    expect((await client.getProject(projectId)).attachments![0]).toMatchObject({ status: 'archived' });
    expect(await impact(projectId, attachment.attachmentId)).toMatchObject({ status: 'archived' });
    expect(await wholeHistory(projectId)).toContain('attachment_archived');

    // The Tutor is no longer offered the file, and nothing it asks reaches it.
    const mark = tutorRequests.length;
    scripts.push([read('allegati/appunti.md')], [explain('replica')]);
    await say(projectId, session.refs.sessionId!, 1, 'Rileggi gli appunti');
    expect(tutorRequests.slice(mark).some((request) => request.includes(NOTE_MARKER))).toBe(false);
  }, 600_000);
});

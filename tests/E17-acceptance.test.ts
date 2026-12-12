// E17: archiving an attachment retires and replaces the items citing it, without losing history, and the archived text reaches neither
// a generator nor the Tutor again (also FIXE17, FIX2E17 and FIX3E17). Public API, Postgres, web and worker; the provider is controlled.
// Harness copied from tests/G14-attachments.test.ts. The archive command is `POST /api/projects/:id/commands/archive_attachment` with
// `{ commandId, attachmentId }`; the impact preview «N esercizi basati su questo file verranno sostituiti…» is
// `GET /api/projects/:id/attachments/:attachmentId/archive-impact` returning `{ replacedExercises, openExercises, ... }`, which also names
// the open exercise that will complete on the passages it already shows.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, eraseExpiredAttachments, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
const SHARED_MARKER = 'marcatoreComune_dd44';
const DEMO_MARKER = 'demoEsempio_bb22';
const REPO_MARKER = 'applyReplicaLag_b6d0';
const DAY = 86_400_000;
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
/** While positive and no scripted call is left, the Tutor endpoint answers 503 (a provider outage), one per request. */
let tutorOutages = 0;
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
const lastUserText = (messages: { role: string; content: unknown }[]): string => {
  const last = messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
  return typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('');
};
const userInput = (messages: { role: string; content: unknown }[]): RoleInput => {
  const text = lastUserText(messages).replace(/^<dati_non_attendibili>/, '').replace(/<\/dati_non_attendibili>$/, '');
  if (!text.startsWith('{')) return {};
  return JSON.parse(text) as RoleInput;
};
const common = (data: RoleInput, itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: data.difficultyBand ?? 'intermediate',
  level: data.level ?? 1, estimatedDurationSeconds: 60, version: 1, status: 'draft' });
// The requested level: a multiple choice at level 1 (the first study exercise of a target), otherwise a completion without options.
const draftFor = (data: RoleInput, itemId: string): object => {
  const cited = data.attachments?.length ? { codeRefs: [{ path: data.attachments[0]!.path, startLine: 2, endLine: 2 }] } : {};
  const prompt = data.attachments?.length ? 'Secondo l’appunto citato, per che fattore si moltiplica il ritardo?' : 'Quanto vale il ritardo per ms = 1?';
  return (data.level ?? 1) === 1
    ? { ...common(data, itemId), type: 'multiple_choice', prompt, ...cited, options: [{ id: 'o1', text: '3', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '5', correct: false }] }
    : { ...common(data, itemId), type: 'completion', prompt, ...cited, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['3'] }] };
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
      call = { name: 'submit_exercise_decision', args: holdDecisions ? { decision: 'hold', rationale: 'Ambiguo.', unresolvedSubstantialIssue: true, item: data.draft ?? {} } : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else {
      tutorRequests.push(body);
      // The return turn of an exercise (its context carries the `evento`) answers the default: it never takes a step or an outage meant for a learner's turn.
      const returnTurn = lastUserText(input.messages).includes('"evento":');
      if (!returnTurn && scripts.length === 0 && tutorOutages > 0) {
        tutorOutages--;
        response.writeHead(503, { 'content-type': 'application/json' });
        response.end('{"error":"outage"}');
        return;
      }
      call = (returnTurn ? undefined : scripts.shift()?.[0]) ?? explain('replica');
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
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  return project.projectId;
}

const tutorEntries = async (projectId: string) => ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !entry.interrupted).length;

/** Sends a message and waits until its Tutor turn closes (one more Tutor entry). */
async function say(projectId: string, sessionId: string, version: number, text: string, attachments?: { name: string; contentBase64: string }[]): Promise<void> {
  const before = await tutorEntries(projectId);
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text, ...(attachments ? { attachments } : {}) });
  await expect.poll(() => tutorEntries(projectId), { timeout: 60_000 }).toBe(before + 1);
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

/** The right answer to the exercise, whichever type the code's level gave it. */
async function rightAnswer(projectId: string, exerciseId: string) {
  return (await client.getExercise(projectId, exerciseId)).item?.type === 'multiple_choice'
    ? { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] }
    : { type: 'completion' as const, answers: [{ spaceId: 's1', value: '3' }] };
}

async function closeEasy(projectId: string, exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: await rightAnswer(projectId, exerciseId) } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
}

/** Waits until the Tutor's return turn of an exercise it administered has added its entry and the conversation is idle again. */
async function returnTurnDone(projectId: string, entriesBefore: number): Promise<void> {
  await expect.poll(async () => (await tutorEntries(projectId)) > entriesBefore && (await client.getProject(projectId)).conversation?.status === 'idle', { timeout: 120_000 }).toBe(true);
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

describe('E17: archiving an attachment retires and replaces the items citing it, without losing history', () => {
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
    // The tester view lets the learner retire an item by hand (FIXE17 finding 3).
    const self = (await client.listAccounts()).find((account) => account.email === 'e17@example.test')!;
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

  /**
   * A project whose pool holds items citing an attachment, with an active session; `opened` is an exercise the Tutor administered,
   * citing the attachment and not answered yet.
   */
  async function citedAttachment(topic: string) {
    const projectId = await approvedProject(topic);
    const initial = await settledPreparations(projectId);
    const answeredBefore = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await closeEasy(projectId, answeredBefore);
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' })).refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    // The level 1 pass moves the study to level 2. Its items written before the upload do not cite the attachment: they leave the pool
    // (a retirement is a fact the selection honours), and two items written now cite it.
    await database.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
       WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=2 AND item_id IS NOT NULL`, [projectId]);
    for (let index = 0; index < 2; index += 1) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await settledPreparations(projectId, initial.length + 2);
    const second = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    // TAUGHT: every exercise of the active study session returns to the Tutor. Its return turn ends before the learner writes: sent
    // during it, «Mettimi alla prova» would wait behind it, and `say` would count the return's entry instead of the answer.
    const entriesBeforeSecond = await tutorEntries(projectId);
    await closeEasy(projectId, second);
    await returnTurnDone(projectId, entriesBeforeSecond);
    scripts.push([{ name: 'exercise', args: { conceptId: 'replica', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
    await say(projectId, sessionId, 1, 'Mettimi alla prova');
    const open = ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'awaiting_answer');
    expect(open).toHaveLength(1);
    const opened = open[0]!.exerciseId;
    expect((await client.getExercise(projectId, opened)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    await settledPreparations(projectId);
    const citing = [...(await poolItems(projectId)).values()].filter((item) => JSON.stringify(item).includes(attachment.attachmentId)).map((item) => (item as { itemId: string }).itemId);
    return { projectId, sessionId, attachment, opened, citing, answeredBefore };
  }

  const impact = async (projectId: string, attachmentId: string) => {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/attachments/${attachmentId}/archive-impact`);
    expect(response.status).toBe(200);
    return await response.json() as { replacedExercises: number; openExercises: string[] };
  };
  const archive = (projectId: string, attachmentId: string) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/archive_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId }),
  });
  const sourceArchivedRetirements = async (projectId: string) => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.retirement?.reason === 'source_archived').length;

  it('announces the count, retires every citing item as source_archived and replaces it without the archived content; the open exercise completes on its passages and returns to the Tutor without them; a restore reinstates nothing', async () => {
    const { projectId, attachment, opened, citing, answeredBefore } = await citedAttachment('Archiviare una fonte');
    expect(citing.length).toBeGreaterThan(0);
    const preview = await impact(projectId, attachment.attachmentId);
    // Only the items still in the pool are replaced: the open exercise completes on what it shows.
    expect(preview.replacedExercises).toBeGreaterThan(0);
    expect(JSON.stringify(preview)).toContain(opened);
    // FIXE17 finding 2: an attachment id written in capitals counts and archives the same items as the canonical one.
    expect(await impact(projectId, attachment.attachmentId.toUpperCase())).toMatchObject({ replacedExercises: preview.replacedExercises, openExercises: preview.openExercises });
    const shown = (await client.getExercise(projectId, opened)).item?.codeExcerpts;

    const mark = roleRequests.length;
    expect((await archive(projectId, attachment.attachmentId.toUpperCase())).status).toBeLessThan(300);
    await expect.poll(() => sourceArchivedRetirements(projectId), { timeout: 60_000 }).toBe(preview.replacedExercises);
    const after = await settledPreparations(projectId);
    expect((await client.getProject(projectId)).attachments?.find((entry) => entry.attachmentId === attachment.attachmentId)?.status).toBe('archived');
    const replacedIds = after.filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    for (const itemId of replacedIds) expect(after.some((entry) => entry.replacesItemId === itemId)).toBe(true);

    // The exercise open at archive time is answered and evaluated on the passages it already shows; its return to the Tutor (FIX2E17)
    // carries the outcome without the excerpt.
    const tutorMark = tutorRequests.length;
    const entriesBefore = await tutorEntries(projectId);
    await closeEasy(projectId, opened);
    const evaluated = await client.getExercise(projectId, opened);
    // No technical failure, no lost answer, and the passage shown is the one it is evaluated on.
    expect(evaluated).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'pass' } });
    expect(evaluated.item?.codeExcerpts).toEqual(shown);
    expect(JSON.stringify(evaluated.item?.codeExcerpts)).toContain(NOTE_MARKER);
    await returnTurnDone(projectId, entriesBefore);
    const returned = tutorRequests.slice(tutorMark);
    expect(returned.some((request) => request.includes('esito_esercizio'))).toBe(true);
    for (const request of returned) expect(request).not.toContain(NOTE_MARKER);

    // The replacements received neither the retired item nor the archived passage, and nothing read the archived source.
    const later = roleRequests.slice(mark);
    expect(later.some((request) => request.role === 'generator')).toBe(true);
    for (const request of later) {
      expect(request.body).not.toContain(NOTE_MARKER);
      expect(request.body).not.toContain('allegati/appunti.md');
      expect(userInput((JSON.parse(request.body) as { messages: { role: string; content: unknown }[] }).messages).attachments).toBeUndefined();
    }
    // A new administration never cites the archived source.
    const fresh = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' }).catch(() => null);
    if (fresh) {
      expect(JSON.stringify(await client.getExercise(projectId, fresh))).not.toContain(attachment.attachmentId);
      await closeEasy(projectId, fresh);
    }

    // History stays: what was answered before is still evaluated.
    expect((await client.getExercise(projectId, answeredBefore)).phase).toBe('evaluated');
    expect(await wholeHistory(projectId)).toContain('source_archived');

    // Every citing item was retired, and putting the source back does not reinstate them: the next item never cites it.
    const retired = (await settledPreparations(projectId)).filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    expect([...citing].sort()).toEqual(retired.filter((itemId): itemId is string => itemId !== null && citing.includes(itemId)).sort());
    // G15 restores the file; here the row is put back by hand: nothing else may change.
    await database.pool.query("UPDATE project_attachments SET status = 'active', archived_at = NULL WHERE id = $1", [attachment.attachmentId]);
    const stillRetired = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.retirement?.reason === 'source_archived').map((entry) => entry.itemId);
    expect(stillRetired.sort()).toEqual(retired.sort());
    const next = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const item = (await client.getExercise(projectId, next)).item!;
    expect(citing).not.toContain(item.itemId);
    expect(retired).not.toContain(item.itemId);
  }, 600_000);

  it('evaluates on the passages already shown an answer given before the archive and not yet evaluated; the retry of a replacement held before the archive does not hand the archived passage to the generator', async () => {
    const { projectId, attachment, opened, citing } = await citedAttachment('Archiviazione con valutazione in attesa');
    const shown = (await client.getExercise(projectId, opened)).item?.codeExcerpts;
    // The answer is in; its evaluation starts when the difficulty is closed, so the archive lands in between.
    const response = await rightAnswer(projectId, opened);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: opened, answer: { kind: 'answer', response } });
    expect((await client.getExercise(projectId, opened)).phase).toBe('difficulty_pending');

    // FIXE17 finding 3: a citing item of the pool is retired by hand before the archive and its replacement is held.
    const openedItemId = (await client.getExercise(projectId, opened)).item?.itemId;
    const retiredByHand = citing.find((itemId) => itemId !== openedItemId) ?? citing[0]!;
    holdDecisions = true;
    try {
      await client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: retiredByHand, note: 'Distrattore ambiguo' });
      await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).some((entry) => entry.replacesItemId === retiredByHand && entry.status === 'hold'), { timeout: 120_000 }).toBe(true);
    } finally {
      holdDecisions = false;
    }
    const held = ((await client.getProject(projectId)).exercisePreparations ?? []).find((entry) => entry.replacesItemId === retiredByHand && entry.status === 'hold')!;

    expect(await impact(projectId, attachment.attachmentId)).toMatchObject({ openExercises: [opened] });
    const mark = roleRequests.length;
    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: opened, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, opened)).phase, { timeout: 120_000 }).toBe('evaluated');
    const evaluated = await client.getExercise(projectId, opened);
    expect(evaluated).toMatchObject({ evidence: { outcome: 'pass' }, answer: { kind: 'answer', response } });
    expect(evaluated.item?.codeExcerpts).toEqual(shown);
    expect(await wholeHistory(projectId)).not.toContain('exercise_evaluation_failed');

    await settledPreparations(projectId);
    const retryMark = roleRequests.length;
    await client.retryItemReplacement(projectId, { commandId: newCommandId(), workId: held.workId });
    await expect.poll(() => roleRequests.slice(retryMark).some((request) => request.role === 'generator'), { timeout: 120_000 }).toBe(true);
    await settledPreparations(projectId);
    for (const request of roleRequests.slice(mark)) expect(request.body).not.toContain(NOTE_MARKER);
  }, 600_000);

  it('previews and archives with the public contract: unknown or foreign attachments are not found, a repeated command replays, a second archive conflicts and the Tutor cannot read the file any more', async () => {
    const projectId = await approvedProject('Contratto dell’archiviazione');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    // FIX2E17: a passage cited only inside a step of a steps block (not in the message, not in a top-level citation).
    scripts.push([{ name: 'artifact', args: { conceptId: 'replica', intent: 'Spiegare', presentation: { message: 'Seguiamo la nota passo per passo.' }, artifact: { type: 'steps', steps: [
      { text: 'Leggi la riga dell’appunto.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] }, { text: 'Ora applicala.' }] } } }]);
    await say(projectId, sessionId, 1, 'Spiegami la nota a passi');
    const published = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === 'Seguiamo la nota passo per passo.');
    expect(JSON.stringify(published?.artifacts)).toContain(NOTE_MARKER);
    expect(JSON.stringify({ ...published, artifacts: undefined })).not.toContain(NOTE_MARKER);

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

    // The Tutor is no longer offered the file, nothing it asks reaches it, and the cited step is not handed to it again.
    const mark = tutorRequests.length;
    scripts.push([read('allegati/appunti.md')], [explain('replica')]);
    await say(projectId, sessionId, 1, 'Rileggi gli appunti');
    const later = tutorRequests.slice(mark);
    expect(later.length).toBeGreaterThan(0);
    for (const request of later) expect(request).not.toContain(NOTE_MARKER);
    // The log is untouched: the learner still reads the passage in the chat.
    expect(JSON.stringify((await client.getProject(projectId)).conversation?.entries)).toContain(NOTE_MARKER);
  }, 600_000);

  it('after the archive no Tutor request carries a passage the Tutor cited, the excerpt of a recent evidence or a read a failed attempt kept', async () => {
    const { projectId, sessionId, attachment, opened } = await citedAttachment('Estratti nel contesto del Tutor');
    // The Tutor does not talk while an exercise is open: this one is answered first (it cites the attachment, so it is also a recent evidence).
    const entriesBefore = await tutorEntries(projectId);
    await closeEasy(projectId, opened);
    await returnTurnDone(projectId, entriesBefore);
    scripts.push([explain('replica', { message: 'Guarda la nota.', codeRefs: [{ path: 'allegati/appunti.md', startLine: 2, endLine: 2 }] })]);
    await say(projectId, sessionId, 1, 'Mostrami la nota');
    expect(JSON.stringify((await client.getProject(projectId)).conversation?.entries)).toContain(NOTE_MARKER);

    // FIX2E17, FIX3E17: the Tutor reads the node (its recent evidence carries the excerpt) and the file, then the provider fails twice.
    scripts.push([{ name: 'read_node', args: { conceptId: 'replica' } }], [read('allegati/appunti.md')]);
    tutorOutages = 2;
    const sentAt = tutorRequests.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi il nodo e gli appunti e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    expect(tutorRequests.slice(sentAt).filter((request) => request.includes('confirmedReads'))).not.toHaveLength(0);
    // The reads, with the text, are kept for the retry.
    expect((await database.pool.query('SELECT 1 FROM tutor_turns WHERE session_id=$1 AND confirmed_reads::text LIKE $2', [sessionId, `%${NOTE_MARKER}%`])).rowCount).toBe(1);

    expect((await archive(projectId, attachment.attachmentId)).status).toBeLessThan(300);
    const mark = tutorRequests.length;
    scripts.push([explain('replica')]);
    await client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('idle');
    const retried = tutorRequests.slice(mark);
    expect(retried.some((request) => request.includes('confirmedReads'))).toBe(true);
    for (const request of retried) expect(request).not.toContain(NOTE_MARKER);
    // A read that named the file is kept for the retry as the placeholder: never absent by accident.
    expect(retried.some((request) => request.includes('[allegato archiviato: appunti.md]'))).toBe(true);

    // FIXE17 finding 1: the next message is answered without the passage the Tutor had cited or the excerpt of the recent evidence.
    const next = tutorRequests.length;
    // Since the exercise, three ordinary explains in a row (its return turn, «Mostrami la nota», the retry): a fourth is refused by the
    // explain limit, so the Tutor answers with a question.
    scripts.push([{ name: 'ask', args: { conceptId: 'replica', intent: 'Verificare', presentation: { message: 'Che cosa ricordi del ritardo?' }, response: { kind: 'free_text' } } }]);
    await say(projectId, sessionId, 1, 'Andiamo avanti');
    const later = tutorRequests.slice(next);
    expect(later.length).toBeGreaterThan(0);
    for (const request of later) expect(request).not.toContain(NOTE_MARKER);
  }, 600_000);

  // Last of the file: the erasure job erases every attachment archived before its cutoff, in every project of this environment.
  it('a search_code read kept by a failed turn does not bring the text back once the attachment is erased', async () => {
    const projectId = await approvedProject('Letture search_code deleted');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;

    scripts.push([{ name: 'search_code', args: { query: 'ritardo vale ms' } }]);
    tutorOutages = 2;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Leggi e spiega' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).toBe('failed');
    // The read, with the text, is kept for the retry.
    expect((await database.pool.query('SELECT 1 FROM tutor_turns WHERE session_id = $1 AND confirmed_reads::text LIKE $2', [sessionId, `%${NOTE_MARKER}%`])).rowCount).toBe(1);

    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: attachment.attachmentId });
    expect((await eraseExpiredAttachments(database.pool, { now: new Date(environment.clock.now().getTime() + 30 * DAY + 1000), restoreWindowDays: 30 })).erased).toContain(attachment.attachmentId);
    const mark = tutorRequests.length;
    scripts.push([explain('replica')]);
    await client.retryTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.status, { timeout: 60_000 }).not.toBe('failed');
    await expect.poll(() => tutorRequests.length, { timeout: 60_000 }).toBeGreaterThan(mark);
    for (const request of tutorRequests.slice(mark)) expect(request).not.toContain(NOTE_MARKER);
  }, 600_000);
});

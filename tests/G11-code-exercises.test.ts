// G11 public API: «Dove succede?», read limits, privacy of repository items, excerpts read from the same copy by generator
// and solver, and stability against new sources.
//
// The controlled provider draws each project's drafts from the scenario written into the target statement of that
// project's roadmap (generated while the test that owns the project runs), so a pool refill of an earlier project keeps
// producing that project's drafts instead of the current test's.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const SOURCE_MARKER = 'applyReplicaLag_c41e';
const SECOND_LINE = 'return ms * 3 + 41_07;';
const ATTACHMENT_MARKER = 'allegatoNuovo_5d2b';
const EXCLUDED_MARKER = 'vendoredSecret_91c2';
const QUOTE_PROMPT = 'Nella riga citata, quanto vale il risultato per ms = 1?';
const performanceId = crypto.randomUUID();

const scenarios = ['quote', 'quote-excluded', 'where', 'where-missing', 'where-twins', 'where-allegati'] as const;
type Scenario = (typeof scenarios)[number];
/** The scenario of the next roadmap; it becomes part of that project's target statement. */
let roadmapScenario: Scenario = 'quote';
let environment: TestEnvironment;
let client: MentatClient;
let root = '';
let cookie = '';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
/** Generator requests that offered the read tools, by item ID (the preparation work). */
const generatorReadOffers = new Map<string, number>();
/** Items whose generator received the content of the copy among its reads. */
const generatorReadSource = new Set<string>();
/** What the solver received for each request, as parsed from its input. */
const solverRequests: DraftRequest[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

interface DraftRequest { itemId?: string; statement?: string; prompt?: string; level?: number; difficultyBand?: string; draft?: object; repositoryReads?: unknown[]; options?: { id: string; text: string; codeRef?: { path: string; startLine?: number; endLine?: number } }[] }
const common = (request: DraftRequest, itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: request.difficultyBand ?? 'intermediate',
  level: request.level ?? 1, estimatedDurationSeconds: 60, version: 1, status: 'draft' });
function draftFor(request: DraftRequest, itemId: string): object {
  const scenario = scenarios.find((candidate) => request.statement?.endsWith(`[${candidate}]`)) ?? 'quote';
  if (scenario === 'quote' || scenario === 'quote-excluded') {
    const quoted = { ...common(request, itemId), prompt: QUOTE_PROMPT, codeRefs: [scenario === 'quote' ? { path: 'src/replica.ts', startLine: 2, endLine: 2 } : { path: 'node_modules/dep/index.js', startLine: 1, endLine: 1 }] };
    // Level 2 (after a level-1 pass) admits no options: the same quoted question becomes a completion to fill in.
    return request.level === 2
      ? { ...quoted, type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['4110'] }] }
      : { ...quoted, type: 'multiple_choice', options: [{ id: 'o1', text: '4110', correct: true }, { id: 'o2', text: '3', correct: false }, { id: 'o3', text: '4107', correct: false }] };
  }
  if (scenario === 'where-twins') {
    return { ...common(request, itemId), type: 'multiple_choice', prompt: 'Quale funzione esegue i lavori in coda?', options: [
      { id: 'o1', text: 'handle()', correct: true, codeRef: { path: 'src/jobs.ts', startLine: 1, endLine: 1 } },
      { id: 'o2', text: 'handle()', correct: false, codeRef: { path: 'src/http.ts', startLine: 1, endLine: 1 } },
      { id: 'o3', text: 'README.md', correct: false, codeRef: { path: 'README.md' } },
    ] };
  }
  if (scenario === 'where-allegati') {
    return { ...common(request, itemId), type: 'multiple_choice', prompt: 'In quale cartella degli esempi si trova la demo?', options: [
      { id: 'o1', text: 'esempi', correct: true, codeRef: { path: 'allegati/esempi' } },
      { id: 'o2', text: 'altri', correct: false, codeRef: { path: 'allegati/altri' } },
      { id: 'o3', text: 'vari', correct: false, codeRef: { path: 'allegati/vari' } },
    ] };
  }
  return { ...common(request, itemId), type: 'multiple_choice', prompt: 'Dove si calcola il ritardo della replica?', options: [
    { id: 'o1', text: `${SOURCE_MARKER}()`, correct: true, codeRef: { path: 'src/replica.ts', startLine: 1, endLine: 3 } },
    { id: 'o2', text: 'README.md', correct: false, codeRef: { path: 'README.md' } },
    { id: 'o3', text: 'docs', correct: false, codeRef: { path: scenario === 'where' ? 'docs' : 'docs/missing' } },
  ] };
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const last = input.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
    const text = typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('');
    const data: DraftRequest = text.startsWith('{') ? JSON.parse(text) as DraftRequest : {};
    let call: { name: string; args: object };
    if (offered.includes('propose_roadmap')) call = { name: 'propose_roadmap', args: {
      version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: `Orientarsi nel calcolo del ritardo [${roadmapScenario}]`, requiredLevel: 2 }],
      performances: [{ id: performanceId, description: 'Leggere il codice', conceptIds: ['replica'] }],
    } };
    else if (offered.includes('submit_exercise_draft')) {
      const itemId = data.itemId ?? crypto.randomUUID();
      if (JSON.stringify(data.repositoryReads ?? []).includes(SOURCE_MARKER)) generatorReadSource.add(itemId);
      // This generator keeps reading as long as reading is offered: the code must stop offering it.
      if (offered.includes('read_file')) {
        generatorReadOffers.set(itemId, (generatorReadOffers.get(itemId) ?? 0) + 1);
        call = { name: 'read_file', args: { path: 'src/replica.ts' } };
      } else call = { name: 'submit_exercise_draft', args: { item: draftFor(data, itemId) } };
    } else if (offered.includes('submit_solver_feedback')) {
      solverRequests.push(data);
      // The solver reads the same copy once before answering.
      call = offered.includes('read_file') && !data.repositoryReads ? { name: 'read_file', args: { path: 'src/replica.ts' } }
        : { name: 'submit_solver_feedback', args: { answer: 'o1', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
    } else if (offered.includes('submit_exercise_decision')) {
      call = { name: 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: data.draft ?? {} } };
    } else call = { name: 'explain', args: { conceptId: 'replica', intent: 'Rispondere', presentation: { message: 'Ricevuto.' } } };
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function approvedProject(topic: string, repository: boolean, scenario: Scenario): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read the code' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
  if (repository) {
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
  }
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere il codice' }] });
  roadmapScenario = scenario;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  const proposed = await client.getProject(project.projectId);
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return project.projectId;
}

async function settledPreparations(projectId: string) {
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 120_000 }).toBe(true);
  return (await client.getProject(projectId)).exercisePreparations ?? [];
}

describe('G11 exercises on the code', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g11-code-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    mkdirSync(join(source, 'docs'), { recursive: true });
    mkdirSync(join(source, 'node_modules', 'dep'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), '# Replica demo\n');
    mkdirSync(join(source, 'allegati', 'esempi'), { recursive: true });
    mkdirSync(join(source, 'allegati', 'altri'), { recursive: true });
    writeFileSync(join(source, 'docs', 'guide.md'), '# Guida\n');
    writeFileSync(join(source, 'src', 'http.ts'), 'export function handle() { return "http"; }\n');
    writeFileSync(join(source, 'src', 'jobs.ts'), 'export function handle() { return "jobs"; }\n');
    writeFileSync(join(source, 'allegati', 'esempi', 'demo.ts'), 'export const demo = 1;\n');
    writeFileSync(join(source, 'allegati', 'altri', 'note.ts'), 'export const note = 2;\n');
    mkdirSync(join(source, 'allegati', 'vari'), { recursive: true });
    writeFileSync(join(source, 'allegati', 'vari', 'extra.ts'), 'export const extra = 3;\n');
    writeFileSync(join(source, 'src', 'replica.ts'), `export function ${SOURCE_MARKER}(ms: number): number {\n  ${SECOND_LINE}\n}\n`);
    writeFileSync(join(source, 'node_modules', 'dep', 'index.js'), `module.exports = '${EXCLUDED_MARKER}';\n`);
    git('add', '-f', '.');
    git('commit', '-m', 'fixture');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g11-code@example.test', username: 'learner', password: 'a-long-g11-code-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      // The solver must be an independent model (E04): same endpoint, different model.
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('offers «Dove succede?» with verified file, folder and function options, corrected by code, and bounds the reads', async () => {
    const projectId = await approvedProject('Dove succede', true, 'where');
    const preparations = await settledPreparations(projectId);
    expect(preparations.some((entry) => entry.status === 'admitted')).toBe(true);
    // The generator never got more than the allowed reads: then only the draft tool was offered and it answered.
    // The count is per item (the preparation work), so other projects' preparations do not add to it.
    const admittedOffers = preparations.filter((entry) => entry.status === 'admitted').map((entry) => generatorReadOffers.get(entry.itemId!));
    expect(admittedOffers.every((count) => count === 15)).toBe(true);

    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const exercise = await client.getExercise(projectId, exerciseId);
    expect(exercise.item?.snapshotId).toEqual(expect.any(String));
    const references = exercise.item?.options?.map((option) => option.codeRef);
    expect(references).toHaveLength(3);
    expect(references).toEqual(expect.arrayContaining([{ path: 'README.md' }, { path: 'docs' }, { path: 'src/replica.ts', startLine: 1, endLine: 3 }]));
    expect(JSON.stringify(exercise)).not.toMatch(/"correct"/);
    // Corrected by code, wrong first: a pass would move the next study exercise to level 2, where «Dove succede?» (multiple choice) does not exist.
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o3'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ evidence: { outcome: 'fail', closedScorerVersion: expect.any(String) } });

    const right = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: right, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: right, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, right)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(await client.getExercise(projectId, right)).toMatchObject({ evidence: { outcome: 'pass', closedScorerVersion: expect.any(String) } });
  }, 300_000);

  it('never admits «Dove succede?» without a repository or with an option the copy does not contain', async () => {
    const withoutRepository = await approvedProject('Senza repository', false, 'where');
    const plain = await settledPreparations(withoutRepository);
    expect(plain.some((entry) => entry.status === 'admitted')).toBe(false);
    // The learner's request prepares a new item interactively (R09): it is refused the same way and no exercise starts.
    await expect(client.administerExercise(withoutRepository, { commandId: newCommandId(), targetId: 't1' })).resolves.not.toHaveProperty('refs.exerciseId');
    expect((await settledPreparations(withoutRepository)).some((entry) => entry.status === 'admitted')).toBe(false);
    expect((await client.getProject(withoutRepository)).exercises ?? []).toEqual([]);

    const missing = await approvedProject('Opzione mancante', true, 'where-missing');
    const refused = await settledPreparations(missing);
    expect(refused.some((entry) => entry.status === 'admitted')).toBe(false);
    expect(refused.every((entry) => entry.failure === 'invalid_draft')).toBe(true);
  }, 400_000);

  it('never admits an item that cites an excluded entry', async () => {
    const projectId = await approvedProject('Riferimento escluso', true, 'quote-excluded');
    expect((await settledPreparations(projectId)).some((entry) => entry.status === 'admitted')).toBe(false);
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(EXCLUDED_MARKER);
    // With nothing admitted, the learner's request starts a new interactive preparation (R09) and never an exercise;
    // that preparation cites the same excluded entry and is refused too.
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' })).resolves.not.toHaveProperty('refs.exerciseId');
    expect((await settledPreparations(projectId)).some((entry) => entry.status === 'admitted')).toBe(false);
    const after = await client.getProject(projectId);
    expect(after.exercises ?? []).toEqual([]);
    expect(JSON.stringify(after)).not.toContain(EXCLUDED_MARKER);
  }, 300_000);

  it('keeps repository items private and unchanged when new sources arrive', async () => {
    const projectId = await approvedProject('Privato e stabile', true, 'quote');
    // Every item of the first fill is prepared before the new source: the one administered at the end was prepared earlier too.
    const preparations = await settledPreparations(projectId);
    expect(preparations.some((entry) => entry.status === 'admitted')).toBe(true);
    // Generator and solver read the same copy: the generator of an admitted item of this project received the source among
    // its reads, and so did a solver of this scenario (the quoted prompt exists only in this project).
    expect(preparations.some((entry) => entry.status === 'admitted' && generatorReadSource.has(entry.itemId!))).toBe(true);
    expect(solverRequests.some((request) => request.prompt === QUOTE_PROMPT && JSON.stringify(request.repositoryReads ?? []).includes(SOURCE_MARKER))).toBe(true);
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const before = await client.getExercise(projectId, exerciseId);
    // The learner can answer without opening the repository: the cited line is part of the exercise.
    expect(before.item?.codeExcerpts).toEqual([{ path: 'src/replica.ts', startLine: 2, endLine: 2, content: `  ${SECOND_LINE}` }]);

    // Another account sees neither the project nor its code exercises.
    const other = await client.createAccount({ email: 'g11-other@example.test', password: 'a-long-g11-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-g11-other-password' }) });
    expect(login.status).toBe(200);
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    for (const route of [`/api/projects/${projectId}/exercises/${exerciseId}`, `/api/projects/${projectId}`, `/api/projects/${projectId}/events/history`]) {
      const response = await fetch(`${environment.baseUrl}${route}`, { headers: { cookie: otherCookie } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(SECOND_LINE);
    }

    // A new source (an attachment, sent once the exercise is closed) does not touch what was already prepared.
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Ecco una fonte nuova',
      attachments: [{ name: 'nota.txt', contentBase64: Buffer.from(`${ATTACHMENT_MARKER}\n`).toString('base64') }] });
    expect((await client.getProject(projectId)).attachments).toHaveLength(1);
    const after = await client.getExercise(projectId, exerciseId);
    expect(after.item).toEqual(before.item);
    expect(after).toMatchObject({ evidence: { outcome: 'pass' } });
    // The Tutor turn of that message closes before a new exercise can start.
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation?.entries ?? []), { timeout: 60_000 }).toContain('Ricevuto.');
    // Items prepared earlier and administered now still carry their original text, excerpt and version.
    const next = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const later = await client.getExercise(projectId, next);
    expect(later.item).toMatchObject({ version: 1, prompt: before.item?.prompt, snapshotId: before.item?.snapshotId, codeExcerpts: before.item?.codeExcerpts });
    expect(JSON.stringify(later)).not.toContain(ATTACHMENT_MARKER);
  }, 300_000);

  it('gives the solver the code reference of every option, so identical option texts stay distinguishable, and never the answer', async () => {
    const projectId = await approvedProject('Opzioni gemelle', true, 'where-twins');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    // Only this project's drafts have the twin options (the scenario is fixed by its roadmap), so only its solver requests count.
    const twins = solverRequests.filter((request) => request.options?.some((option) => option.text === 'handle()'));
    expect(twins.length).toBeGreaterThan(0);
    for (const request of twins) {
      expect(request.options!.map((option) => option.codeRef).sort((a, b) => (a?.path ?? '').localeCompare(b?.path ?? ''))).toEqual([
        { path: 'README.md' }, { path: 'src/http.ts', startLine: 1, endLine: 1 }, { path: 'src/jobs.ts', startLine: 1, endLine: 1 }]);
      expect(JSON.stringify(request)).not.toMatch(/"correct"/);
    }
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ evidence: { outcome: 'pass' } });
  }, 300_000);

  it('admits «Dove succede?» whose options are repository folders under allegati/, keeping their own path and snapshot', async () => {
    const projectId = await approvedProject('Cartelle sotto allegati', true, 'where-allegati');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const exercise = await client.getExercise(projectId, exerciseId);
    expect(exercise.item?.snapshotId).toEqual(expect.any(String));
    expect(exercise.item?.options?.map((option) => option.codeRef)).toEqual(expect.arrayContaining([{ path: 'allegati/esempi' }, { path: 'allegati/altri' }, { path: 'allegati/vari' }]));
  }, 300_000);
});

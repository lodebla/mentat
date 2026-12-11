// G15: archiving warns, restoring brings back the same attachment within thirty days, never past the active limit or the deadline;
// archive and restore are facts a subscriber sees, with exact refusals and an exact boundary of the window.
// Real Postgres, web and worker. The restore command is `POST /api/projects/:id/commands/restore_attachment` with
// `{ commandId, attachmentId }`. The clock is injected and moved across a restart, as in tests/F19-product-retention.test.ts:
// every restart also runs the worker's startup sweep (G16), which erases what is past the window.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const NOTE_MARKER = 'appuntoRitardo_77e1';
const NOTE_TEXT = `# Appunti\nil ritardo vale ms * 3 (${NOTE_MARKER})\nterza riga\n`;
const OLD_MARKER = 'versioneVecchia_aa11';
const DAY = 86_400_000;
/** The instant every process reads at its start: moving it needs `environment.restart()`. */
let now = new Date('2026-01-02T03:04:05.000Z');
/** Active attachments of a project may hold at most this many bytes in these tests. */
const ACTIVE_LIMIT = 300;
const SHARED_MARKER = 'marcatoreComune_dd44';
const DEMO_MARKER = 'demoEsempio_bb22';
const REPO_MARKER = 'applyReplicaLag_b6d0';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let client: MentatClient;
let root = '';
let cookie = '';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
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
      call = explain('replica');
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
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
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
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 120_000 }).toBe('evaluated');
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

describe('G15 acceptance: archive warns, restore brings back the same attachment within thirty days, never past the limit or the deadline', () => {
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
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g15@example.test', username: 'learner', password: 'a-long-g15-password', birthYear: 1990 });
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
    const administer = () => administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    // The level-1 pass moves the target to level 2, whose band starts over from the pool the approval prepared; an easy pass there asks the harder band.
    await closeEasy(projectId, await administer());
    await closeEasy(projectId, await administer());
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    await say(projectId, session.refs.sessionId!, 1, 'Ecco i miei appunti', [file('appunti.md', NOTE_TEXT)]);
    const attachment = (await client.getProject(projectId)).attachments![0]!;
    const second = await administer();
    await settledPreparations(projectId, initial.length + 1);
    await closeEasy(projectId, second);
    const opened = await administer();
    expect((await client.getExercise(projectId, opened)).item?.codeExcerpts).toMatchObject([{ source: { attachmentId: attachment.attachmentId } }]);
    await settledPreparations(projectId);
    return { projectId, attachment };
  }

  const restore = (projectId: string, attachmentId: string, commandId = newCommandId()) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/restore_attachment`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId, attachmentId }),
  });
  const attachmentsOf = async (projectId: string) => (await client.getProject(projectId)).attachments ?? [];
  /** Every public event of the project, all pages of the history, as text. */
  const wholeHistory = async (projectId: string) => JSON.stringify(await allEvents(projectId));

  /** Moves the injected clock forward by `ms` and restarts every process so that they read it; the session is renewed. */
  async function travel(ms: number): Promise<void> {
    now = new Date(now.getTime() + ms);
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'g15@example.test', password: 'a-long-g15-password' });
  }

  /** A project with an active session and one message per file, each with that file attached. */
  async function attached(topic: string, names: string[]) {
    const projectId = await approvedProject(topic);
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    for (const name of names) await say(projectId, session.refs.sessionId!, 1, `Ecco ${name}`, [file(name, `# ${name}\nriga ${name}\n`)]);
    const all = await attachmentsOf(projectId);
    return { projectId, attachments: names.map((name) => all.find((entry) => entry.name === name)!) };
  }

  it('warns with count, kept history and the thirty days, then restores the same attachment without reinstating retired items', async () => {
    const { projectId, attachment } = await citedAttachment('Archiviare e ripristinare');
    const preview = await client.getAttachmentArchiveImpact(projectId, attachment.attachmentId);
    expect(preview.replacedExercises).toBeGreaterThan(0);
    expect(preview.notice).toContain(String(preview.replacedExercises));
    expect(preview.notice).toMatch(/storico/i);
    expect(preview.notice).toMatch(/30 giorni|trenta giorni/i);

    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: attachment.attachmentId });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.filter((entry) => entry.retirement?.reason === 'source_archived').length ?? 0, { timeout: 60_000 }).toBe(preview.replacedExercises);
    await settledPreparations(projectId);
    const retiredBefore = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.retirement).map((entry) => [entry.itemId, entry.retirement]);

    await travel(29 * DAY);
    const command = newCommandId();
    const restored = await restore(projectId, attachment.attachmentId, command);
    expect(restored.status).toBeLessThan(300);
    // The same command repeated is answered with the same receipt.
    expect(await (await restore(projectId, attachment.attachmentId, command)).json()).toEqual(await restored.json());

    // Same identity, same copy, same stable logical path.
    const back = (await attachmentsOf(projectId)).find((entry) => entry.attachmentId === attachment.attachmentId)!;
    expect(back).toMatchObject({ status: 'active', logicalPath: attachment.logicalPath, source: attachment.source });
    expect(await (await authenticatedFetch(`${environment.baseUrl}${back.contentUrl}`)).text()).toBe(NOTE_TEXT);
    // Retired items stay retired and the completed replacements stay.
    const retiredAfter = (await client.getProject(projectId)).exercisePreparations!.filter((entry) => entry.retirement).map((entry) => [entry.itemId, entry.retirement]);
    expect(retiredAfter).toEqual(expect.arrayContaining(retiredBefore));
    expect(retiredAfter).toHaveLength(retiredBefore.length);

    // The restored attachment is offered again to later generations. Administering an item does not generate anything while the pool holds the requested
    // band (the original awaited a generation that never starts, and swallowed the error), so a generation is asked the public way: retiring a pool item queues its replacement.
    const mark = roleRequests.length;
    // Retiring is a tester action on the owner's own data (I01).
    const self = (await client.listAccounts()).find((account) => account.email === 'g15@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const poolItem = (await client.getProject(projectId)).exercisePreparations!.find((entry) => entry.status === 'admitted' && !entry.retirement)!;
    await client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: poolItem.itemId!, note: 'Verifica della fonte ripristinata' });
    await expect.poll(() => roleRequests.slice(mark).some((request) => request.role === 'generator'
      && (userInput((JSON.parse(request.body) as { messages: { role: string; content: unknown }[] }).messages).attachments ?? []).some((entry) => entry.path === attachment.logicalPath)), { timeout: 120_000 }).toBe(true);
    // The tests that follow share the account: they run without the tester view.
    await client.setTesterView({ active: false });
  }, 900_000);

  it('refuses a restore over the active limit, lets only one of two concurrent restores fit, and refuses any restore after thirty days', async () => {
    const projectId = await approvedProject('Limite e scadenza');
    const session = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
    const sessionId = session.refs.sessionId!;
    await say(projectId, sessionId, 1, 'Primo file', [file('primo.md', `${'a'.repeat(159)}\n`)]);
    const first = (await attachmentsOf(projectId)).find((entry) => entry.name === 'primo.md')!;
    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: first.attachmentId });
    await say(projectId, sessionId, 1, 'Secondo file', [file('secondo.md', `${'b'.repeat(199)}\n`)]);
    const second = (await attachmentsOf(projectId)).find((entry) => entry.name === 'secondo.md')!;
    // The preparations the approval opened add events of their own: they settle before the history is counted.
    await settledPreparations(projectId);
    // 200 active bytes + 160 restored would exceed 300: refused, nothing changes.
    const before = { attachments: await attachmentsOf(projectId), events: (await allEvents(projectId)).length };
    const refused = await restore(projectId, first.attachmentId);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(await attachmentsOf(projectId)).toEqual(before.attachments);
    expect((await allEvents(projectId)).length).toBe(before.events);

    // Both archived: each fits alone, both together would not. Two concurrent restores: exactly one wins.
    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: second.attachmentId });
    const results = await Promise.all([restore(projectId, first.attachmentId), restore(projectId, second.attachmentId)]);
    expect(results.map((response) => response.status < 300).filter(Boolean)).toHaveLength(1);
    const active = (await attachmentsOf(projectId)).filter((entry) => entry.status === 'active');
    expect(active).toHaveLength(1);
    expect(active.reduce((total, entry) => total + entry.byteSize, 0)).toBeLessThanOrEqual(ACTIVE_LIMIT);

    // Past thirty days the still archived one can no longer come back.
    const stillArchived = (await attachmentsOf(projectId)).find((entry) => entry.status !== 'active' && [first.attachmentId, second.attachmentId].includes(entry.attachmentId))!;
    await travel(31 * DAY);
    const expired = await restore(projectId, stillArchived.attachmentId);
    expect(expired.status).toBeGreaterThanOrEqual(400);
    expect(expired.status).toBeLessThan(500);
    expect((await attachmentsOf(projectId)).find((entry) => entry.attachmentId === stillArchived.attachmentId)?.status).not.toBe('active');
  }, 900_000);

  it('publishes the archiving and the restore as confirmed facts to a subscriber, and the snapshot agrees', async () => {
    const { projectId, attachments: [note] } = await attached('Fatti in diretta', ['nota.md']);
    const seq = (await client.getProject(projectId)).asOfSeq;
    const controller = new AbortController();
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${seq}&protocol=1`, { signal: controller.signal });
    expect(response.ok).toBe(true);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    const until = async (marker: string) => {
      const deadline = Date.now() + 60_000;
      while (!stream.includes(marker)) {
        if (Date.now() > deadline) throw new Error(`The stream never carried ${marker}: ${stream}`);
        const chunk = await reader.read();
        if (chunk.done) throw new Error(`SSE ended before ${marker}.`);
        stream += decoder.decode(chunk.value, { stream: true });
      }
    };
    try {
      await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: note!.attachmentId });
      await until('event: attachment_archived');
      expect(stream).toContain(note!.attachmentId);
      expect((await attachmentsOf(projectId))[0]).toMatchObject({ status: 'archived', restorableUntil: new Date(now.getTime() + 30 * DAY).toISOString() });
      await client.restoreAttachment(projectId, { commandId: newCommandId(), attachmentId: note!.attachmentId });
      await until('event: attachment_restored');
      expect((await attachmentsOf(projectId))[0]).toMatchObject({ status: 'active', attachmentId: note!.attachmentId });
      expect((await attachmentsOf(projectId))[0]!.restorableUntil).toBeUndefined();
    } finally {
      controller.abort();
    }
  }, 600_000);

  it('answers a restore that cannot apply with a 4xx and no change: active file, unknown id, another account, a reused command', async () => {
    const { projectId, attachments: [note] } = await attached('Rifiuti del ripristino', ['nota.md']);
    const eventsBefore = (await wholeHistory(projectId)).length;
    const active = await restore(projectId, note!.attachmentId);
    expect(active.status).toBe(409);
    expect(await active.json()).toMatchObject({ conflictType: 'attachment_not_archived' });
    expect((await restore(projectId, crypto.randomUUID())).status).toBe(404);
    const created = await client.createAccount({ email: 'g15-other@example.test', password: 'a-long-g15-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: created.email, password: 'a-long-g15-other-password' }) });
    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: note!.attachmentId });
    const foreign = await fetch(`${environment.baseUrl}/api/projects/${projectId}/commands/restore_attachment`, { method: 'POST', headers: { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '', 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), attachmentId: note!.attachmentId }) });
    expect(foreign.status).toBe(404);
    expect((await attachmentsOf(projectId))[0]).toMatchObject({ status: 'archived' });
    expect((await wholeHistory(projectId)).match(/attachment_restored/g)).toBeNull();
    // A command id reused for another attachment is refused; the same payload replays; the first restore changed one thing only.
    const command = newCommandId();
    expect((await restore(projectId, note!.attachmentId, command)).status).toBe(200);
    expect((await restore(projectId, note!.attachmentId, command)).status).toBe(200);
    expect((await restore(projectId, crypto.randomUUID(), command)).status).toBe(409);
    expect((await wholeHistory(projectId)).match(/"type":"attachment_restored"/g)).toHaveLength(1);
    expect((await attachmentsOf(projectId))[0]).toMatchObject({ status: 'active' });
    expect((await wholeHistory(projectId)).length).toBeGreaterThan(eventsBefore);
  }, 600_000);

  it('restores at the very last instant of the window and refuses one second later', async () => {
    const { projectId, attachments: [first, second] } = await attached('Confine dei trenta giorni', ['uno.md', 'due.md']);
    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: first!.attachmentId });
    await client.archiveAttachment(projectId, { commandId: newCommandId(), attachmentId: second!.attachmentId });
    await travel(30 * DAY);
    expect((await restore(projectId, first!.attachmentId)).status).toBeLessThan(300);
    await travel(1_000);
    // The restart of `travel` runs the worker's sweep, which erases what is past the window: the restore waits for that erasure, so the
    // refusal is the one of an erased file (the decision for a file still archived and expired is the engine's `expired`).
    await expect.poll(async () => (await attachmentsOf(projectId)).find((entry) => entry.attachmentId === second!.attachmentId)?.status, { timeout: 120_000 }).toBe('deleted');
    const late = await restore(projectId, second!.attachmentId);
    expect(late.status).toBe(409);
    expect(await late.json()).toMatchObject({ conflictType: 'attachment_deleted' });
    expect((await attachmentsOf(projectId)).map((entry) => [entry.name, entry.status])).toEqual([['uno.md', 'active'], ['due.md', 'deleted']]);
  }, 900_000);
});

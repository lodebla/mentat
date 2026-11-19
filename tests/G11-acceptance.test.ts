// Acceptance tests written by the orchestrator BEFORE the implementation of G11.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Built on G09 (repository copy and read-only tools `list_files`/`read_file`/`search_code`) and E04-E06 (pool
// preparation by generator + independent solver + decision, administration). Assumptions to adapt (and log): the
// generator and the solver are offered `read_file` with `{ path }`, a draft cites code with
// `codeRefs: [{ path, startLine, endLine }]`, and the administered exercise shows the needed excerpt somewhere in its view.
// The behaviour asserted below must not change.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// Markers that exist only inside the fixture repository.
const SOURCE_MARKER = 'applyReplicaLag_7f3a';
const SECOND_LINE = 'return ms * 2 + 77_31;';
const EXCLUDED_MARKER = 'vendoredSecret_91c2';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let client: MentatClient;
let root = '';
let cookie = '';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
// Requests by role, and the path the next drafts cite.
const generatorRequests: string[] = [];
const solverRequests: string[] = [];
let citedPath = 'src/replica.ts';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const draftFor = (itemId: string, targetId: string, targetRevision: string) => ({
  itemId, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice',
  prompt: 'Nella riga citata, quanto vale il risultato per ms = 1?', codeRefs: [{ path: citedPath, startLine: 2, endLine: 2 }],
  options: [{ id: 'o1', text: '7733', correct: true }, { id: 'o2', text: '2', correct: false }, { id: 'o3', text: '7731', correct: false }],
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const offered = (input.tools ?? []).map((tool) => tool.function.name);
    const last = input.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
    const userText = typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('');
    const user = JSON.stringify(last);
    // Read results come back in the next request of the same attempt, as `repositoryReads` (the roadmap generator convention).
    const hasToolResult = input.messages.some((message) => message.role === 'tool' || message.role === 'toolResult') || userText.includes('"repositoryReads"');
    let call: { name: string; args: object };
    if (offered.includes('propose_roadmap')) call = { name: 'propose_roadmap', args: {
      version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: 'Leggere il calcolo del ritardo', requiredLevel: 2 }],
      performances: [{ id: performanceId, description: 'Leggere il codice', conceptIds: ['replica'] }],
    } };
    else if (offered.includes('submit_exercise_draft') || offered.includes('submit_solver_feedback')) {
      const solver = offered.includes('submit_solver_feedback');
      (solver ? solverRequests : generatorRequests).push(body);
      // Both read the copy before answering.
      if (!hasToolResult && offered.includes('read_file')) call = { name: 'read_file', args: { path: 'src/replica.ts' } };
      else if (solver) call = { name: 'submit_solver_feedback', args: { answer: '7733', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false } };
      else {
        const itemId = /"itemId"\s*:\s*\\?"([^"\\]+)/.exec(user)?.[1] ?? crypto.randomUUID();
        call = { name: 'submit_exercise_draft', args: { item: draftFor(itemId, 't1', '1') } };
      }
    }
    else {
      const draft = userText.startsWith('{') ? (JSON.parse(userText) as { draft?: object }).draft : undefined;
      call = { name: offered[0] ?? 'submit_exercise_decision', args: { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: draft ?? draftFor(crypto.randomUUID(), 't1', '1') } };
    }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function approvedRepositoryProject(topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read the code' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere il codice' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 40_000 }).toBe('proposed');
  const proposed = await client.getProject(project.projectId);
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return project.projectId;
}

describe('G11 acceptance: code exercises carry the excerpts they need, read from the same copy', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g11-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    mkdirSync(join(source, 'node_modules', 'dep'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), '# Replica demo\n');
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g11@example.test', username: 'learner', password: 'a-long-g11-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver']) {
      // The solver must be an independent model (E04): same endpoint, different model.
      await client.configureModel({ role: role as 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role === 'solver' ? 'local-solver-model' : 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('generator and solver read the same copy, and the administered exercise embeds the cited line', async () => {
    citedPath = 'src/replica.ts';
    const projectId = await approvedRepositoryProject('Codice autosufficiente');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    // Both roles were given the copy and actually read it.
    expect(generatorRequests.some((body) => body.includes(SOURCE_MARKER))).toBe(true);
    expect(solverRequests.some((body) => body.includes(SOURCE_MARKER))).toBe(true);
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const exercise = await client.getExercise(projectId, receipt.refs.exerciseId!);
    // The learner can answer without opening the repository: the cited line is part of the exercise.
    expect(JSON.stringify(exercise)).toContain(SECOND_LINE);
    expect(JSON.stringify(exercise)).toContain('src/replica.ts');
  }, 180_000);

  it('never admits an item that cites an excluded entry', async () => {
    citedPath = 'node_modules/dep/index.js';
    const projectId = await approvedRepositoryProject('Riferimento escluso');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.length ?? 0, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 90_000 }).toBe(true);
    const snapshot = await client.getProject(projectId);
    expect(snapshot.exercisePreparations?.some((entry) => entry.status === 'admitted')).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain(EXCLUDED_MARKER);
    // With nothing admitted, the learner's request starts a new interactive preparation (R09) and never an exercise;
    // that preparation cites the same excluded entry and is refused too.
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 })).resolves.not.toHaveProperty('refs.exerciseId');
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.every((entry) => entry.status !== 'pending'), { timeout: 90_000 }).toBe(true);
    const after = await client.getProject(projectId);
    expect(after.exercisePreparations?.some((entry) => entry.status === 'admitted')).toBe(false);
    expect(after.exercises ?? []).toEqual([]);
    expect(JSON.stringify(after)).not.toContain(EXCLUDED_MARKER);
  }, 240_000);
});

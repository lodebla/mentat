// R12 acceptance test.
// Public API only; PostgreSQL and workers are real, and the controlled provider is the model boundary.
// Chosen scenarios: (1) generation waits for a successful first import, then uses only its immutable copy while
// preserving the learner's two goals and performance; (2) Repository-verified references survive, while invalid
// references are sent back for correction and removed and reported if they remain.
//
// Contract relied upon:
// - `local:repo` resolves under `MENTAT_REPOSITORY_ROOT/<username>/repo`, while `local:missing` fails;
// - the snapshot exposes `repositorySource.snapshot.snapshotId` and `.commit`;
// - the proposal exposes `roadmap.proposal.concepts[].codeRefs`, and remaining invalid references produce
//   `invalid_code_reference` warning issues;
// - the generator uses Repository's `list_files`, `read_file` and `search_code` tools, and
//   `readRepositoryFile(projectId, path)` reads from the imported snapshot.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: unknown; beforeReply?: () => Promise<void> };
type ProviderRequest = {
  model: string;
  messages: { role: string; content?: unknown }[];
  tools: { function: { name: string } }[];
};

const PERFORMANCE = 'Modificare applyLag nel repository Replica';
const SOURCE_MARKER = 'r12_committed_source_6f31';
const WORKTREE_MARKER = 'r12_uncommitted_source_9a24';
const SOURCE_FILE = `// ${SOURCE_MARKER}\nexport function applyLag(ms: number) {\n  return ms * 2;\n}\n`;

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let performanceId = '';
/** The project (by its performance id, present in every generation request of the project) whose proposals carry invalid references. */
let invalidReferencesFor = '';
/**
 * Scripted tool calls per project, keyed by its performance id: a generation request of another project (a late background one)
 * cannot consume a step meant for this one.
 */
const scriptedCalls = new Map<string, ScriptedCall[]>();
const providerRequests: ProviderRequest[] = [];
const requestsOf = (projectPerformanceId: string) => providerRequests.filter((request) => JSON.stringify(request).includes(projectPerformanceId));
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function proposal(projectPerformanceId: string) {
  const invalidReferences = projectPerformanceId === invalidReferencesFor;
  return {
    version: '1',
    concepts: [{
      id: 'replica',
      title: 'Applicare il ritardo della replica',
      estimatedMinutes: 30,
      prerequisiteIds: [],
      codeRefs: [
        { path: 'src/replica.ts', startLine: 1, endLine: 4 },
        ...(invalidReferences
          ? [{ path: 'missing.ts' }, { path: 'src/replica.ts', startLine: 40, endLine: 42 }]
          : []),
      ],
    }],
    targets: [1, 2, 3].map((n) => ({
      id: `replica-${n}`,
      conceptId: 'replica',
      revision: '1',
      statement: `Obiettivo ${n}: modificare applyLag`,
      requiredLevel: 2,
    })),
    performances: [{ id: projectPerformanceId, description: PERFORMANCE, conceptIds: ['replica'] }],
  };
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as ProviderRequest;
    if (input.model !== 'r12-model') { response.writeHead(500).end(); return; }
    providerRequests.push(input);
    const owner = [...scriptedCalls.keys()].find((id) => body.includes(id));
    const call: ScriptedCall = (owner === undefined ? undefined : scriptedCalls.get(owner)?.shift()) ?? { name: 'propose_roadmap', args: proposal(owner ?? performanceId) };
    await call.beforeReply?.();
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'r12-model',
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index: 0,
            id: 'call-1',
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          }],
        },
        finish_reason: null,
      }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"r12-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

describe('R12 acceptance: roadmaps use verified references from the learner’s repository copy', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-r12-'));
    source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    writeFileSync(join(source, 'src', 'replica.ts'), SOURCE_FILE);

    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    git('add', '-f', '.');
    git('commit', '-m', 'fixture');

    process.env.MENTAT_REPOSITORY_ROOT = root;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing provider address.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'r12@example.test',
      username: 'learner',
      password: 'a-long-r12-password',
      birthYear: 1990,
    });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing provider endpoint credential.');

    for (const role of ['roadmap_generator', 'tutor'] as const) {
      await client.configureModel({
        role,
        provider: 'openai-compatible',
        api: 'openai-completions',
        accessMode: 'local',
        model: role === 'roadmap_generator' ? 'r12-model' : 'r12-tutor',
        endpointCredentialId: endpoint.credentialId,
        apiKeyCredentialId: null,
        parameters: {},
      });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  afterEach(() => {
    invalidReferencesFor = '';
    for (const queue of scriptedCalls.values()) queue.length = 0;
  });

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  async function createProject(): Promise<string> {
    const project = await client.createProject({
      commandId: newCommandId(),
      topic: 'Replica',
      goal: {
        expectedKnowledge: 'Capire la latenza della replica',
        expectedCapabilities: PERFORMANCE,
      },
    });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 90_000 }).toBe('ready');

    performanceId = newCommandId();
    scriptedCalls.set(performanceId, []);
    await client.confirmPerformances(project.projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: PERFORMANCE }],
    });
    return project.projectId;
  }

  it('blocks generation after a failed import, then explores only the successfully imported immutable copy', async () => {
    const projectId = await createProject();

    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:missing' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('failed');

    expect(requestsOf(performanceId)).toHaveLength(0);
    await expect(client.generateRoadmap(projectId, {
      commandId: newCommandId(),
      expectedPerformanceVersion: 1,
    })).rejects.toMatchObject({ status: 409 });
    expect(requestsOf(performanceId)).toHaveLength(0);
    expect((await client.getProject(projectId)).roadmap).toBeUndefined();

    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');

    const imported: ProjectSnapshot = await client.getProject(projectId);
    const copy = imported.repositorySource?.snapshot;
    if (!copy) throw new Error('Completed import has no repository snapshot.');

    // A dirty working tree and an untracked file must not replace or extend the imported copy.
    writeFileSync(join(source, 'src', 'replica.ts'), `// ${WORKTREE_MARKER}\nexport function applyLag(ms: number) {\n  return ms * 99;\n}\n`);
    writeFileSync(join(source, 'src', 'untracked.ts'), `// ${WORKTREE_MARKER}\n`);

    scriptedCalls.get(performanceId)!.push(
      { name: 'list_files', args: { path: '' } },
      { name: 'read_file', args: { path: 'src/replica.ts' } },
      { name: 'search_code', args: { query: 'applyLag' } },
    );
    await client.generateRoadmap(projectId, {
      commandId: newCommandId(),
      expectedPerformanceVersion: 1,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');

    const snapshot: ProjectSnapshot = await client.getProject(projectId);
    expect(snapshot.goal).toEqual({
      expectedKnowledge: 'Capire la latenza della replica',
      expectedCapabilities: PERFORMANCE,
    });
    expect(snapshot.performances?.confirmed).toEqual([{ id: performanceId, statement: PERFORMANCE }]);
    expect(snapshot.roadmap?.proposal?.performances).toEqual([{
      id: performanceId,
      description: PERFORMANCE,
      conceptIds: ['replica'],
    }]);
    expect(snapshot.roadmap?.proposal?.concepts.find((concept) => concept.id === 'replica')?.codeRefs)
      .toEqual([{ path: 'src/replica.ts', startLine: 1, endLine: 4 }]);

    const generationRequests = requestsOf(performanceId);
    expect(generationRequests[0]?.tools.map((tool) => tool.function.name))
      .toEqual(expect.arrayContaining(['list_files', 'read_file', 'search_code', 'propose_roadmap']));
    expect(JSON.stringify(generationRequests)).toContain(copy.snapshotId);
    expect(JSON.stringify(generationRequests)).toContain(copy.commit);
    expect(JSON.stringify(generationRequests)).toContain(SOURCE_MARKER);
    expect(JSON.stringify(generationRequests)).not.toContain(WORKTREE_MARKER);

    const copiedFile = await client.readRepositoryFile(projectId, 'src/replica.ts');
    expect(copiedFile).toMatchObject({ path: 'src/replica.ts', kind: 'file' });
    expect(copiedFile.content).toBe(SOURCE_FILE);
    const generated = (await client.getProjectEventHistory(projectId)).events.find(({ type }) => type === 'roadmap_generation_completed');
    expect(generated?.refs.snapshotId).toBe(copy.snapshotId);
  }, 180_000);

  it('returns invalid references for correction and removes and reports them if they remain', async () => {
    const projectId = await createProject();
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');

    scriptedCalls.get(performanceId)!.push(
      { name: 'list_files', args: { path: '' } },
      { name: 'read_file', args: { path: 'src/replica.ts' } },
      { name: 'search_code', args: { query: 'applyLag' } },
    );
    invalidReferencesFor = performanceId;
    await client.generateRoadmap(projectId, {
      commandId: newCommandId(),
      expectedPerformanceVersion: 1,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
    invalidReferencesFor = '';

    const snapshot: ProjectSnapshot = await client.getProject(projectId);
    const codeRefs = snapshot.roadmap?.proposal?.concepts.flatMap((concept) => concept.codeRefs ?? []) ?? [];
    expect(codeRefs).toEqual([{ path: 'src/replica.ts', startLine: 1, endLine: 4 }]);

    const invalidIssues = snapshot.roadmap?.issues.filter((issue) => issue.code === 'invalid_code_reference') ?? [];
    expect(invalidIssues).toHaveLength(2);
    expect(invalidIssues.every((issue) => issue.severity === 'warning')).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('missing.ts');

    const generationRequests = requestsOf(performanceId);
    expect(JSON.stringify(generationRequests)).toContain('invalid_code_reference');
    expect(generationRequests.length).toBeGreaterThan(1);
  }, 300_000);

  it('keeps list, file and search reads on the accepted copy when an update finishes between tool calls', async () => {
    const projectId = await createProject();
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');
    const original = (await client.getProject(projectId)).repositorySource!.snapshot;
    const atSecondRequest = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const newMarker = 'r12_next_copy_c7ad';
    scriptedCalls.get(performanceId)!.push(
      { name: 'list_files', args: { path: '' } },
      {
        name: 'read_file',
        args: { path: 'src/replica.ts' },
        beforeReply: () => { atSecondRequest.resolve(); return release.promise; },
      },
      { name: 'search_code', args: { query: 'applyLag' } },
    );
    const projectPerformanceId = performanceId;
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    try {
      await atSecondRequest.promise;
      writeFileSync(join(source, 'src', 'replica.ts'), SOURCE_FILE.replace(SOURCE_MARKER, newMarker).replace('* 2', '* 99'));
      git('add', 'src/replica.ts');
      git('commit', '-m', 'advance while generation is blocked');
      const commit = git('rev-parse', 'HEAD');
      await client.updateRepository(projectId, { commandId: newCommandId() });
      await expect.poll(async () => (await client.getProject(projectId)).repositorySource?.snapshot.commit, { timeout: 90_000 }).toBe(commit);
      expect((await client.getProject(projectId)).repositorySource?.snapshot.snapshotId).not.toBe(original.snapshotId);
      expect((await client.readRepositoryFile(projectId, 'src/replica.ts')).content).toContain(newMarker);
    } finally {
      release.resolve();
    }

    await expect.poll(() => requestsOf(projectPerformanceId).length, { timeout: 90_000 }).toBeGreaterThanOrEqual(4);
    const transcript = JSON.stringify(requestsOf(projectPerformanceId));
    expect(transcript).toContain(original.snapshotId);
    expect(transcript).toContain(SOURCE_MARKER);
    expect(transcript).toContain('return ms * 2');
    expect(transcript).not.toContain(newMarker);
    await expect.poll(async () => (await client.getProject(projectId)).roadmap, { timeout: 90_000 })
      .toMatchObject({ status: 'failed', failure: 'repository_changed' });
    expect((await client.getProject(projectId)).roadmap?.proposal).toBeNull();
    const failed = (await client.getProjectEventHistory(projectId)).events.find(({ type }) => type === 'roadmap_generation_failed');
    expect(failed?.refs.snapshotId).toBe(original.snapshotId);
  }, 300_000);

  it('invalidates an unapproved proposal on a new copy and reconfirms all approved targets even when the code is unchanged', async () => {
    const projectId = await createProject();
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 90_000 }).toBe('completed');
    const originalCode = (await client.readRepositoryFile(projectId, 'src/replica.ts')).content;
    const generate = async () => {
      await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
      await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 90_000 }).toBe('proposed');
      return client.getProject(projectId);
    };
    const update = async () => {
      git('commit', '--allow-empty', '-m', 'advance without changing the referenced bytes');
      const commit = git('rev-parse', 'HEAD');
      await client.updateRepository(projectId, { commandId: newCommandId() });
      await expect.poll(async () => (await client.getProject(projectId)).repositorySource?.snapshot.commit, { timeout: 90_000 }).toBe(commit);
      expect((await client.readRepositoryFile(projectId, 'src/replica.ts')).content).toBe(originalCode);
      return client.getProject(projectId);
    };
    const original = await generate();
    const replaced = await update();
    expect(replaced.roadmap).toMatchObject({ status: 'failed', failure: 'repository_changed', proposal: null });
    await expect(client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: original.roadmap!.version }))
      .rejects.toMatchObject({ status: 409 });

    const regenerated = await generate();
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: regenerated.roadmap!.version });
    const renewed = await update();
    const roadmap = renewed.roadmap!;
    expect(renewed.repositorySource?.snapshot.snapshotId).not.toBe(regenerated.repositorySource?.snapshot.snapshotId);
    expect(roadmap).toMatchObject({ status: 'approved', version: regenerated.roadmap!.version + 1 });
    expect(roadmap.proposal?.concepts[0]?.codeRefs).toEqual(regenerated.roadmap?.proposal?.concepts[0]?.codeRefs);
    expect(roadmap.proposal?.targets.map(({ id, revision }) => [id, revision]))
      .toEqual([['replica-1', '2'], ['replica-2', '2'], ['replica-3', '2']]);
    expect(roadmap.proposal?.targetRevisionHistory?.map(({ target }) => target))
      .toEqual(regenerated.roadmap?.proposal?.targets);
    expect(renewed.focus.availability.every(({ learnedTargetCount }) => learnedTargetCount === 0)).toBe(true);
  }, 300_000);
});

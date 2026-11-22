// Target: tests/G18-acceptance.test.ts
// Acceptance test written by the orchestrator BEFORE implementation of G18.
// Public API only (SDK, project snapshot and event history); a local OpenAI-compatible server controls the model.
// The implementer may adapt this test, but must compare against the saved original and justify changes in
// decisions/G18.md. The behaviour asserted below must not get weaker.
//
// Assumptions to adapt (and log):
// - G17 exposes `POST /api/projects/:id/commands/update_repository` with `{ commandId }`;
// - G18 exposes `set_repository_exclusions` with `{ commandId, excludedPaths }` and
//   `apply_repository_exclusions` with `{ commandId }`;
// - change reports are present in the project snapshot and event history, with `status` values
//   `moved`, `renamed`, `changed` and `deleted`;
// - the repository generator uses `propose_roadmap` for verified references and
//   `propose_roadmap_patch` for a deletion that makes a concept obsolete.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const MOVED_MARKER = 'shiftedLag_81a7';
const RENAMED_MARKER = 'renamedRetry_42bf';
const CHANGED_MARKER = 'changedFactor_95d3';
const DELETED_MARKER = 'removedBranch_18ce';
const EXCLUDED_PATH = 'src/obsolete.ts';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let baseCommit = '';
let performanceId = '';
let providerMode: 'initial' | 'commit' | 'exclusions' = 'initial';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function roadmapProposal(): object {
  const commitChanged = providerMode === 'commit';
  const linkedRevision = commitChanged ? '2' : '1';
  const movingRef = commitChanged
    ? { path: 'src/moving.ts', startLine: 2, endLine: 3 }
    : { path: 'src/moving.ts', startLine: 1, endLine: 2 };
  const renamedRef = commitChanged
    ? { path: 'src/renamed.ts', startLine: 1, endLine: 1 }
    : { path: 'src/rename.ts', startLine: 1, endLine: 1 };

  return {
    version: '1',
    concepts: [
      { id: 'moving', title: 'Seguire lo spostamento delle righe', estimatedMinutes: 25, prerequisiteIds: [], codeRefs: [movingRef] },
      { id: 'renamed', title: 'Seguire il file rinominato', estimatedMinutes: 25, prerequisiteIds: [], codeRefs: [renamedRef] },
      { id: 'changed', title: 'Rileggere il codice modificato', estimatedMinutes: 25, prerequisiteIds: [], codeRefs: [{ path: 'src/changed.ts', startLine: 1, endLine: 1 }] },
      {
        id: 'obsolete',
        title: 'Usare il ramo rimosso',
        estimatedMinutes: 25,
        prerequisiteIds: [],
        ...(providerMode === 'initial' ? { codeRefs: [{ path: EXCLUDED_PATH, startLine: 1, endLine: 1 }] } : {}),
      },
      { id: 'foundation', title: 'Capire la latenza', estimatedMinutes: 20, prerequisiteIds: [] },
    ],
    targets: [
      { id: 'moving-target', conceptId: 'moving', revision: linkedRevision, statement: 'Riconoscere le righe spostate', requiredLevel: 2 },
      { id: 'renamed-target', conceptId: 'renamed', revision: linkedRevision, statement: 'Trovare il file rinominato', requiredLevel: 2 },
      { id: 'changed-target', conceptId: 'changed', revision: linkedRevision, statement: 'Rileggere il fattore aggiornato', requiredLevel: 2 },
      { id: 'obsolete-target', conceptId: 'obsolete', revision: linkedRevision, statement: 'Usare il ramo rimosso', requiredLevel: 2 },
      { id: 'foundation-target', conceptId: 'foundation', revision: '1', statement: 'Spiegare la latenza', requiredLevel: 2 },
    ],
    performances: [{
      id: performanceId,
      description: 'Spiegare il codice della replica',
      conceptIds: ['moving', 'renamed', 'changed', 'obsolete', 'foundation'],
    }],
  };
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools?: { function: { name: string } }[] };
    const toolNames = (input.tools ?? []).map((tool) => tool.function.name);
    const call = toolNames.includes('propose_roadmap_patch')
      ? {
          name: 'propose_roadmap_patch',
          args: { operations: [{ type: 'remove_concept', conceptId: 'obsolete' }] },
        }
      : { name: 'propose_roadmap', args: roadmapProposal() };

    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'repo-model',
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
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"repo-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function commitRepositoryChanges(): string {
  writeFileSync(join(source, 'src', 'moving.ts'), `// nuova intestazione\nexport function applyLag() { return '${MOVED_MARKER}'; }\n`);
  git('mv', 'src/rename.ts', 'src/renamed.ts');
  writeFileSync(join(source, 'src', 'changed.ts'), `export const factor = 3; // ${CHANGED_MARKER}\n`);
  git('rm', EXCLUDED_PATH);
  git('add', '-f', '.');
  git('commit', '-m', 'move, change and delete cited code');
  return git('rev-parse', 'HEAD');
}

async function postProjectCommand(projectId: string, name: string, body: object): Promise<Response> {
  if (!environment.baseUrl) throw new Error('Missing test server URL.');
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/${name}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function targetRevisions(snapshot: ProjectSnapshot): Record<string, string> {
  return Object.fromEntries((snapshot.roadmap?.proposal?.targets ?? []).map((target) => [target.id, target.revision]));
}

function supersededTargets(snapshot: ProjectSnapshot): string[] {
  return (snapshot.roadmap?.proposal?.targetRevisionHistory ?? []).map((entry) => entry.target.id).sort();
}

function expectUpdateReport(serialized: string, statuses: readonly string[], paths: readonly string[]): void {
  for (const path of paths) expect(serialized).toContain(path);
  for (const status of statuses) expect(serialized).toContain(`"status":"${status}"`);
}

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

async function approvedProject(topic: string): Promise<string> {
  providerMode = 'initial';
  const project = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Capire il codice della replica', expectedCapabilities: 'Spiegare i riferimenti aggiornati' },
  });
  const projectId = project.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');

  performanceId = newCommandId();
  await client.confirmPerformances(projectId, {
    commandId: newCommandId(),
    expectedVersion: 0,
    performances: [{ id: performanceId, statement: 'Spiegare il codice della replica' }],
  });
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');

  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  const proposed = await client.getProject(projectId);
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('approved');
  return projectId;
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g18-'));
  source = join(root, 'learner', 'repo');
  mkdirSync(join(source, 'src'), { recursive: true });
  git('init', '-b', 'main');
  git('config', 'user.email', 'fixture@example.test');
  git('config', 'user.name', 'Fixture');
  writeFileSync(join(source, 'src', 'moving.ts'), `export function applyLag() { return '${MOVED_MARKER}'; }\n`);
  writeFileSync(join(source, 'src', 'rename.ts'), `export const retryWindow = '${RENAMED_MARKER}';\n`);
  writeFileSync(join(source, 'src', 'changed.ts'), `export const factor = 2; // ${CHANGED_MARKER}\n`);
  writeFileSync(join(source, 'src', 'obsolete.ts'), `export function obsolete() { return '${DELETED_MARKER}'; }\n`);
  git('add', '-f', '.');
  git('commit', '-m', 'initial cited repository');
  baseCommit = git('rev-parse', 'HEAD');
  process.env.MENTAT_REPOSITORY_ROOT = root;

  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing controlled provider.');

  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({
    code: await createBootstrapCode(environment),
    email: 'g18@example.test',
    username: 'learner',
    password: 'a-long-g18-password',
    birthYear: 1990,
  });
  await environment.runCli(
    ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
    `http://127.0.0.1:${address.port}/v1\n`,
  );
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
  if (!endpoint) throw new Error('Missing provider endpoint credential.');
  for (const role of ['roadmap_generator', 'tutor'] as const) {
    await client.configureModel({
      role,
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'repo-model',
      endpointCredentialId: endpoint.credentialId,
      apiKeyCredentialId: null,
      parameters: {},
    });
  }
  for (const disclosure of await client.getProviderDisclosures()) {
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }
}, 120_000);

beforeEach(() => {
  git('reset', '--hard', baseCommit);
  git('clean', '-fd');
  providerMode = 'initial';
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

describe('G18 acceptance: riferimenti verificati, report persistenti e patch esplicite', () => {
  it('aggiorna gli spostamenti, i rinomini e i cambiamenti, ma applica la patch di cancellazione solo dopo conferma', async () => {
    const projectId = await approvedProject('Riferimenti cambiati');
    const before = await client.getProject(projectId);
    const initialSource = before.repositorySource?.snapshot;
    if (!initialSource) throw new Error('Missing initial repository snapshot.');
    const initialRevisions = targetRevisions(before);

    const nextCommit = commitRepositoryChanges();
    providerMode = 'commit';
    const update = await postProjectCommand(projectId, 'update_repository', { commandId: newCommandId() });
    expect(update.ok, await update.clone().text()).toBe(true);
    await expect.poll(async () => (await client.getProject(projectId)).repositorySource?.snapshot.commit, { timeout: 60_000 }).toBe(nextCommit);
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('proposed');

    const proposed = await client.getProject(projectId);
    expect(proposed.roadmap?.status).toBe('approved');
    expect(proposed.repositorySource?.snapshot.snapshotId).not.toBe(initialSource.snapshotId);
    expect(proposed.roadmap?.proposal?.concepts.find((concept) => concept.id === 'moving')?.codeRefs)
      .toEqual([{ path: 'src/moving.ts', startLine: 2, endLine: 3 }]);
    expect(proposed.roadmap?.proposal?.concepts.find((concept) => concept.id === 'renamed')?.codeRefs)
      .toEqual([{ path: 'src/renamed.ts', startLine: 1, endLine: 1 }]);
    expect(proposed.roadmap?.proposal?.concepts.find((concept) => concept.id === 'changed')?.codeRefs)
      .toEqual([{ path: 'src/changed.ts', startLine: 1, endLine: 1 }]);
    expect(proposed.roadmap?.proposal?.concepts.find((concept) => concept.id === 'obsolete')?.codeRefs ?? []).toEqual([]);
    await expect(client.readRepositoryFile(projectId, 'src/renamed.ts')).resolves.toMatchObject({
      content: expect.stringContaining(RENAMED_MARKER),
    });

    const revisions = targetRevisions(proposed);
    for (const targetId of ['moving-target', 'renamed-target', 'changed-target', 'obsolete-target']) {
      expect(revisions[targetId]).not.toBe(initialRevisions[targetId]);
    }
    expect(revisions['foundation-target']).toBe(initialRevisions['foundation-target']);

    const currentConceptIds = (proposed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id);
    const previewConceptIds = (proposed.roadmapPatch?.preview?.concepts ?? []).map((concept) => concept.id);
    expect(currentConceptIds).toContain('obsolete');
    expect((proposed.roadmap?.proposal?.targets ?? []).map((target) => target.id)).toContain('obsolete-target');
    expect(proposed.roadmapPatch?.operations).toContainEqual({ type: 'remove_concept', conceptId: 'obsolete' });
    expect(previewConceptIds).not.toContain('obsolete');

    const statuses = ['moved', 'renamed', 'changed', 'deleted'];
    const paths = ['src/moving.ts', 'src/rename.ts', 'src/renamed.ts', 'src/changed.ts', EXCLUDED_PATH];
    expectUpdateReport(JSON.stringify(proposed), statuses, paths);
    expectUpdateReport(await wholeHistory(projectId), statuses, paths);

    const patch = proposed.roadmapPatch;
    const roadmap = proposed.roadmap;
    if (!patch || !roadmap) throw new Error('Missing proposed roadmap patch.');
    await client.confirmRoadmapPatch(projectId, {
      commandId: newCommandId(),
      workId: patch.workId,
      expectedRoadmapVersion: roadmap.version,
      expectedPatchVersion: patch.version,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 30_000 }).toBe('applied');

    const confirmed = await client.getProject(projectId);
    expect((confirmed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id)).not.toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedConcepts?.map((entry) => entry.concept.id)).toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedTargets?.map((entry) => entry.target.id)).toContain('obsolete-target');
    expectUpdateReport(JSON.stringify(confirmed), statuses, paths);
  }, 300_000);

  it('Applica le nuove esclusioni sullo stesso commit senza nuove revisioni e tratta il file escluso come cancellato', async () => {
    const projectId = await approvedProject('Esclusione di un riferimento');
    const before = await client.getProject(projectId);
    const initialSource = before.repositorySource?.snapshot;
    if (!initialSource) throw new Error('Missing initial repository snapshot.');
    const initialRevisions = targetRevisions(before);
    const initialSupersededTargets = supersededTargets(before);

    const configured = await postProjectCommand(projectId, 'set_repository_exclusions', {
      commandId: newCommandId(),
      excludedPaths: [EXCLUDED_PATH],
    });
    expect(configured.ok, await configured.clone().text()).toBe(true);
    expect((await client.getProject(projectId)).repositorySource?.snapshot.snapshotId).toBe(initialSource.snapshotId);

    providerMode = 'exclusions';
    const applied = await postProjectCommand(projectId, 'apply_repository_exclusions', { commandId: newCommandId() });
    expect(applied.ok, await applied.clone().text()).toBe(true);
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.repositorySource?.snapshot.commit === initialSource.commit
        && snapshot.repositorySource.snapshot.snapshotId !== initialSource.snapshotId;
    }, { timeout: 60_000 }).toBe(true);
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('proposed');

    const proposed = await client.getProject(projectId);
    expect(proposed.repositorySource?.snapshot.commit).toBe(initialSource.commit);
    expect(proposed.repositorySource?.snapshot.snapshotId).not.toBe(initialSource.snapshotId);
    expect(proposed.repositorySource?.snapshot.importReport.excluded.map((entry) => entry.path)).toContain(EXCLUDED_PATH);
    expect(targetRevisions(proposed)).toEqual(initialRevisions);
    expect(supersededTargets(proposed)).toEqual(initialSupersededTargets);
    expect(proposed.roadmap?.status).toBe('approved');
    expect(proposed.roadmap?.proposal?.concepts.find((concept) => concept.id === 'obsolete')?.codeRefs ?? []).toEqual([]);
    expect((proposed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id)).toContain('obsolete');
    expect((proposed.roadmapPatch?.preview?.concepts ?? []).map((concept) => concept.id)).not.toContain('obsolete');
    await expect(client.readRepositoryFile(projectId, EXCLUDED_PATH)).rejects.toMatchObject({ status: 404 });

    expectUpdateReport(JSON.stringify(proposed), ['deleted'], [EXCLUDED_PATH]);
    expectUpdateReport(await wholeHistory(projectId), ['deleted'], [EXCLUDED_PATH]);

    const patch = proposed.roadmapPatch;
    const roadmap = proposed.roadmap;
    if (!patch || !roadmap) throw new Error('Missing proposed roadmap patch.');
    await client.confirmRoadmapPatch(projectId, {
      commandId: newCommandId(),
      workId: patch.workId,
      expectedRoadmapVersion: roadmap.version,
      expectedPatchVersion: patch.version,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 30_000 }).toBe('applied');

    const confirmed = await client.getProject(projectId);
    expect((confirmed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id)).not.toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedTargets?.map((entry) => entry.target.id)).toContain('obsolete-target');
    expect(supersededTargets(confirmed)).toEqual(initialSupersededTargets);
    expectUpdateReport(JSON.stringify(confirmed), ['deleted'], [EXCLUDED_PATH]);
  }, 300_000);
});

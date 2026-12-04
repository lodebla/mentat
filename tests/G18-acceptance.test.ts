// G18: verified repository references, persistent change reports and explicit patches, through the public API (SDK, project
// snapshot and event history); a local OpenAI-compatible server controls the model.
//
// The test relies on:
// - G17 exposes `POST /api/projects/:id/commands/update_repository` with `{ commandId }`;
// - `set_search_exclusion` also accepts the repository path list when the learner presses «Applica»;
// - change reports are present in the project snapshot and event history, with `status` values
//   `moved`, `renamed`, `changed` and `deleted`;
// - refresh_repository_references proposes only verified references plus optional patch operations;
//   the command confirming the patch remains unchanged.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import type { ProjectSnapshot, StaticArtifact } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const MOVED_MARKER = 'shiftedLag_81a7';
const RENAMED_MARKER = 'renamedRetry_42bf';
const CHANGED_MARKER = 'changedFactor_95d3';
const PREVIOUS_FACTOR = 'originalFactor_9de1';
const DELETED_MARKER = 'removedBranch_18ce';
const EXCLUDED_PATH = 'src/obsolete.ts';

let environment: TestEnvironment;
let database: DatabaseConnection;
/** The projects of the running test: before the next test resets the shared Git folder and the provider mode, their work must be over. */
const testProjects: string[] = [];
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let baseCommit = '';
let performanceId = '';
let providerMode: 'initial' | 'commit' | 'exclusions' | 'artifact-race' = 'initial';
const refreshInputs: string[] = [];
const artifactInputs: string[] = [];
const tutorInputs: string[] = [];
const LIST_UPDATED_ARTIFACTS = 'Elenca i diagrammi con i riferimenti aggiornati.';
type ProviderInput = { model: string; tools?: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
const ARTIFACT_B = 'snapshotB_05c8';
const ARTIFACT_C = 'snapshotC_739b';
let heldArtifact: { entered: boolean; release: PromiseWithResolvers<void> } | undefined;
let artifactPath = 'src/changed.ts';
let wholeArtifactFile = false;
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
  const movingRef = { path: 'src/moving.ts', startLine: 1, endLine: 2 };
  const renamedRef = { path: 'src/rename.ts', startLine: 1, endLine: 1 };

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
        codeRefs: [{ path: EXCLUDED_PATH, startLine: 1, endLine: 1 }],
      },
      { id: 'foundation', title: 'Capire la latenza', estimatedMinutes: 20, prerequisiteIds: [] },
    ],
    targets: [
      { id: 'moving-target', conceptId: 'moving', revision: '1', statement: 'Riconoscere le righe spostate', requiredLevel: 2 },
      { id: 'renamed-target', conceptId: 'renamed', revision: '1', statement: 'Trovare il file rinominato', requiredLevel: 2 },
      { id: 'changed-target', conceptId: 'changed', revision: '1', statement: 'Rileggere il fattore aggiornato', requiredLevel: 2 },
      { id: 'obsolete-target', conceptId: 'obsolete', revision: '1', statement: 'Usare il ramo rimosso', requiredLevel: 2 },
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
  request.on('end', async () => {
    const input: ProviderInput = JSON.parse(body);
    const toolNames = (input.tools ?? []).map((tool) => tool.function.name);
    let call: { name: string; args: object };
    if (input.model === 'roadmap-model' && toolNames.includes('refresh_repository_references')) {
      refreshInputs.push(body);
      const references: { conceptId: string; codeRefs: { path: string; startLine: number; endLine: number }[] }[] = [{ conceptId: 'obsolete', codeRefs: [] }];
      const line = refreshInputs.length === 1 ? 900 : 1;
      if (providerMode === 'commit') references.push({ conceptId: 'changed', codeRefs: [{ path: 'src/changed.ts', startLine: line, endLine: line }] });
      call = { name: 'refresh_repository_references', args: { references, operations: [{ type: 'remove_concept', conceptId: 'obsolete' }] } };
      if (providerMode === 'artifact-race') {
        call = { name: 'refresh_repository_references', args: { references: [{ conceptId: 'changed', codeRefs: [{ path: artifactPath, startLine: 1, endLine: 1 }] }] } };
      }
    } else if (input.model === 'artifact-model' && toolNames.includes('submit_artifact')) {
      artifactInputs.push(body);
      call = { name: 'submit_artifact', args: {
        type: 'diagram', source: 'flowchart LR\n A --> B',
        semanticSummary: body.includes(ARTIFACT_B) ? 'Diagramma B.' : body.includes(ARTIFACT_C) ? 'Diagramma C.'
          : providerMode === 'initial' ? 'Diagramma storico.' : 'Diagramma rigenerato.',
        ...(providerMode === 'commit' || providerMode === 'artifact-race' ? { codeRefs: [{ path: artifactPath, startLine: 1, endLine: 1 }] } : {}),
      } };
      if (heldArtifact && body.includes(ARTIFACT_B)) {
        heldArtifact.entered = true;
        await heldArtifact.release.promise;
      }
    } else if (input.model === 'tutor-model' && toolNames.includes('explain')) {
      tutorInputs.push(body);
      call = body.includes(LIST_UPDATED_ARTIFACTS)
        ? input.messages.some(({ role }) => role === 'tool')
          ? { name: 'explain', args: { conceptId: 'changed', intent: 'Elencare', presentation: { message: 'Ho controllato i diagrammi disponibili.' } } }
          : { name: 'list_artifacts', args: { conceptId: 'changed' } }
        : providerMode === 'exclusions'
        ? body.includes(DELETED_MARKER)
          ? { name: 'explain', args: { conceptId: 'foundation', intent: 'Spiegare', presentation: { message: 'La copia corrente contiene di nuovo il file.' } } }
          : { name: 'read_file', args: { path: EXCLUDED_PATH, startLine: 1, endLine: 1 } }
        : { name: 'explain', args: { conceptId: 'changed', intent: 'Spiegare', presentation: { message: 'Ecco il fattore.', artifacts: [{
          type: 'diagram', goal: 'Spiega il calcolo aggiornato',
          codeRefs: [wholeArtifactFile ? { path: artifactPath } : { path: artifactPath, startLine: 1, endLine: 1 }],
        }] } } };
    } else if (input.model === 'roadmap-model' && toolNames.includes('propose_roadmap')) {
      call = { name: 'propose_roadmap', args: roadmapProposal() };
    } else {
      response.writeHead(400).end('Unexpected model or tools');
      return;
    }

    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled',
      object: 'chat.completion.chunk',
      created: 1,
      model: input.model,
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
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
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

async function updateEvent(projectId: string, after: number): Promise<string> {
  const controller = new AbortController();
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, {
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]),
  });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    for (;;) {
      const update = /(?:^|\n)event: repository_update_completed\ndata: ([^\n]+)\n\n/.exec(transcript);
      if (update?.[1]) return update[1];
      if (transcript.includes('event: resync\n')) throw new Error(`No repository update fact: ${transcript}`);
      const next = await reader.read();
      if (next.done) throw new Error(`No repository update fact: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

function artifacts(snapshot: ProjectSnapshot): StaticArtifact[] {
  return (snapshot.conversation?.entries ?? []).flatMap((entry) => entry.artifacts ?? []).filter((artifact): artifact is StaticArtifact => 'note' in artifact);
}

async function approvedProject(topic: string): Promise<string> {
  providerMode = 'initial';
  const project = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Capire il codice della replica', expectedCapabilities: 'Spiegare i riferimenti aggiornati' },
  });
  const projectId = project.projectId;
  testProjects.push(projectId);
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');

  performanceId = newCommandId();
  await client.confirmPerformances(projectId, {
    commandId: newCommandId(),
    expectedVersion: 0,
    performances: [{ id: performanceId, statement: 'Spiegare il codice della replica' }],
  });
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');

  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  const proposed = await client.getProject(projectId);
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('approved');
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
  writeFileSync(join(source, 'src', 'changed.ts'), `export const factor = 2; // ${PREVIOUS_FACTOR}\n`);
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
  database = createDatabase(environment.databaseUrl);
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
  for (const [role, model] of [['roadmap_generator', 'roadmap-model'], ['tutor', 'tutor-model'], ['artifact_generator', 'artifact-model']] as const) {
    await client.configureModel({
      role,
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model,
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
  refreshInputs.length = 0;
  artifactInputs.length = 0;
  tutorInputs.length = 0;
  artifactPath = 'src/changed.ts';
  wholeArtifactFile = false;
});

// Background work of a test (a reference refresh, an artifact regenerated on the new copy, an import) reads the Git folder and the
// provider mode: it has to be over before `beforeEach` resets them for the next test.
afterEach(async () => {
  const projectIds = testProjects.splice(0);
  if (projectIds.length === 0) return;
  await expect.poll(async () => (await database.pool.query<{ open: number }>(
    `SELECT count(*)::int AS open FROM work_items WHERE project_id = ANY($1::uuid[]) AND status IN ('accepted', 'running')
       AND work_type IN ('import_repository', 'generate_roadmap', 'generate_artifact', 'refresh_artifact_data')`, [projectIds],
  )).rows[0]?.open, { timeout: 60_000, interval: 100 }).toBe(0);
});

afterAll(async () => {
  await database?.pool.end();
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
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'changed', access: 'learner_request' });
    const sessionId = activation.refs.sessionId!;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mostra il diagramma del fattore.' });
    await expect.poll(async () => artifacts(await client.getProject(projectId)).find((artifact) => artifact.status === 'ready')?.semanticSummary,
      { timeout: 60_000 }).toBe('Diagramma storico.');
    const originalArtifact = artifacts(await client.getProject(projectId)).find((artifact) => artifact.status === 'ready')!;
    expect(originalArtifact.citations?.[0]).toMatchObject({ snapshotId: initialSource.snapshotId, content: expect.stringContaining(PREVIOUS_FACTOR) });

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
    expect(refreshInputs[0]).toContain(CHANGED_MARKER);
    expect(refreshInputs[0]).not.toContain(PREVIOUS_FACTOR);
    expect(refreshInputs[1]).toContain('missing or out of range');
    expect(proposed.roadmap?.proposal?.targets.map((target) => ({ ...target, revision: null })))
      .toEqual(before.roadmap?.proposal?.targets.map((target) => ({ ...target, revision: null })));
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
    expectUpdateReport(await updateEvent(projectId, before.asOfSeq), statuses, paths);
    const publicReport = await client.getRepositoryImportReport(projectId);
    expect(publicReport.changeReport).toEqual(proposed.repositorySource?.snapshot.changeReport);
    expect(publicReport.changeReport?.previousSnapshotId).toBe(initialSource.snapshotId);
    await expect.poll(async () => artifacts(await client.getProject(projectId)).find((artifact) => artifact.replacesArtifactId === originalArtifact.artifactId)?.status,
      { timeout: 60_000 }).toBe('ready');
    const activeArtifacts = artifacts(await client.getProject(projectId));
    expect(activeArtifacts.find(({ artifactId }) => artifactId === originalArtifact.artifactId)).toEqual({
      ...originalArtifact, status: 'retired', note: expect.stringContaining('ritirato'),
    });
    expect(activeArtifacts.find(({ replacesArtifactId }) => replacesArtifactId === originalArtifact.artifactId)).toMatchObject({
      status: 'ready', semanticSummary: 'Diagramma rigenerato.',
      citations: [expect.objectContaining({ snapshotId: publicReport.snapshotId, content: expect.stringContaining(CHANGED_MARKER) })],
    });
    expect(artifactInputs[1]).toContain(CHANGED_MARKER);
    expect(artifactInputs[1]).not.toContain(PREVIOUS_FACTOR);

    const firstListCall = tutorInputs.length;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: LIST_UPDATED_ARTIFACTS });
    await expect.poll(() => tutorInputs.length, { timeout: 60_000 }).toBe(firstListCall + 2);
    const listed: ProviderInput = JSON.parse(tutorInputs[firstListCall + 1]!);
    const toolResult = listed.messages.findLast(({ role }) => role === 'tool');
    expect(toolResult).toBeDefined();
    expect(JSON.stringify(toolResult?.content)).not.toContain(originalArtifact.artifactId);
    expect(JSON.stringify(toolResult?.content)).toContain(activeArtifacts.find(({ replacesArtifactId }) => replacesArtifactId === originalArtifact.artifactId)!.artifactId);

    const patch = proposed.roadmapPatch;
    const roadmap = proposed.roadmap;
    if (!patch || !roadmap) throw new Error('Missing proposed roadmap patch.');
    await client.confirmRoadmapPatch(projectId, {
      commandId: newCommandId(),
      workId: patch.workId,
      expectedRoadmapVersion: roadmap.version,
      expectedPatchVersion: patch.version,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('applied');

    const confirmed = await client.getProject(projectId);
    expect((confirmed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id)).not.toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedConcepts?.map((entry) => entry.concept.id)).toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedTargets?.map((entry) => entry.target.id)).toContain('obsolete-target');
    expectUpdateReport(JSON.stringify(confirmed), statuses, paths);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    expect(await wholeHistory(projectId)).not.toContain('Diagramma storico.');
    expect(await wholeHistory(projectId)).not.toContain('Diagramma rigenerato.');
  }, 300_000);

  it('Applica le nuove esclusioni sullo stesso commit senza nuove revisioni e tratta il file escluso come cancellato', async () => {
    const projectId = await approvedProject('Esclusione di un riferimento');
    const before = await client.getProject(projectId);
    const initialSource = before.repositorySource?.snapshot;
    if (!initialSource) throw new Error('Missing initial repository snapshot.');
    const initialRevisions = targetRevisions(before);
    const initialSupersededTargets = supersededTargets(before);

    // The editor's draft does not change effective exclusions before «Applica».
    const originTip = git('rev-parse', 'HEAD');
    expect(originTip).toBe(initialSource.commit);
    writeFileSync(join(source, 'src', 'new-on-main.ts'), 'export const afterImport = true;\n');
    git('add', '-f', '.');
    git('commit', '-m', 'advance the branch without updating the project');
    expect(git('rev-parse', 'HEAD')).not.toBe(initialSource.commit);
    expect((await client.getProject(projectId)).repositorySource?.snapshot).toEqual(initialSource);
    providerMode = 'exclusions';
    const applied = await postProjectCommand(projectId, 'set_search_exclusion', { commandId: newCommandId(), excludedPaths: [EXCLUDED_PATH] });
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
    expect(proposed.repositorySource?.snapshot.excludedPaths).toEqual([EXCLUDED_PATH]);
    expect(proposed.repositorySource?.ref).toBe(before.repositorySource?.ref);
    await expect(client.readRepositoryFile(projectId, 'src/new-on-main.ts')).rejects.toMatchObject({ status: 404 });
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
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status, { timeout: 60_000 }).toBe('applied');

    const confirmed = await client.getProject(projectId);
    expect((confirmed.roadmap?.proposal?.concepts ?? []).map((concept) => concept.id)).not.toContain('obsolete');
    expect(confirmed.roadmap?.proposal?.archivedTargets?.map((entry) => entry.target.id)).toContain('obsolete-target');
    expect(supersededTargets(confirmed)).toEqual(initialSupersededTargets);
    expectUpdateReport(JSON.stringify(confirmed), ['deleted'], [EXCLUDED_PATH]);

    const savedExcludedReport = await client.getRepositoryImportReport(projectId);
    const savedExcludedPaths = savedExcludedReport.excludedPaths;
    const reinclude = await client.applyRepositoryExclusions(projectId, { commandId: newCommandId(), excludedPaths: [] });
    await expect.poll(async () => {
      const update = (await client.getProject(projectId)).repositoryUpdate;
      return update && update.updateId === reinclude.refs.repositoryImportId ? update.status : null;
    }, { timeout: 60_000 }).toBe('updated');
    const reincluded = await client.getProject(projectId);
    expect(reincluded.repositorySource?.snapshot).toMatchObject({ commit: initialSource.commit, excludedPaths: [], changeReport: { references: [] } });
    expect(reincluded.repositorySource?.snapshot.snapshotId).not.toBe(savedExcludedReport.snapshotId);
    expect(targetRevisions(reincluded)).toEqual(targetRevisions(confirmed));
    expect(supersededTargets(reincluded)).toEqual(initialSupersededTargets);
    await expect(client.readRepositoryFile(projectId, EXCLUDED_PATH)).resolves.toMatchObject({ content: expect.stringContaining(DELETED_MARKER) });
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'foundation', access: 'learner_request' });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Leggi di nuovo il file.' });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some(({ text }) =>
      text === 'La copia corrente contiene di nuovo il file.'), { timeout: 60_000 }).toBe(true);
    expect(tutorInputs[0]).not.toContain(DELETED_MARKER);
    expect(tutorInputs[1]).toContain(DELETED_MARKER);
    await expect(client.getRepositoryImportReport(projectId, undefined, savedExcludedReport.snapshotId)).resolves.toEqual(savedExcludedReport);
    await expect(client.getRepositoryImportReport(projectId, undefined, initialSource.snapshotId)).resolves.toMatchObject({
      snapshotId: initialSource.snapshotId, counts: initialSource.importReport.counts, entries: initialSource.importReport.excluded, excludedPaths: initialSource.excludedPaths,
    });
    expect(savedExcludedPaths).toEqual([EXCLUDED_PATH]);
  }, 300_000);

  it('conserva impostazioni e copia se il commit fissato non è più pubblicato', async () => {
    const projectId = await approvedProject('Commit non disponibile per Applica');
    const before = await client.getProject(projectId);
    const report = await client.getRepositoryImportReport(projectId);
    git('checkout', '--orphan', 'replacement');
    git('rm', '-rf', '.');
    writeFileSync(join(source, 'README.md'), 'Different history\n');
    git('add', '.');
    git('commit', '-m', 'replace main with unrelated history');
    git('branch', '-M', 'main');
    const receipt = await client.applyRepositoryExclusions(projectId, { commandId: newCommandId(), excludedPaths: [EXCLUDED_PATH] });
    await expect.poll(async () => {
      const update = (await client.getProject(projectId)).repositoryUpdate;
      return update && update.updateId === receipt.refs.repositoryImportId ? update.status : null;
    }, { timeout: 60_000 }).toBe('failed');
    const failed = await client.getProject(projectId);
    expect(failed.repositoryUpdate).toMatchObject({ errorCode: 'repository_commit_unavailable',
      message: `Il commit \`${report.commit.slice(0, 7)}\` non è più disponibile su \`local:repo\`: usa Aggiorna` });
    expect(failed.repositorySource).toEqual(before.repositorySource);
    expect(targetRevisions(failed)).toEqual(targetRevisions(before));
    expect(failed.roadmapPatch).toEqual(before.roadmapPatch);
    await expect(client.getRepositoryImportReport(projectId)).resolves.toEqual(report);
    await expect(client.readRepositoryFile(projectId, EXCLUDED_PATH)).resolves.toMatchObject({ content: expect.stringContaining(DELETED_MARKER) });
  }, 180_000);

  it('rispetta il vincolo di una sola importazione e annulla senza installare la bozza', async () => {
    const projectId = await approvedProject('Annullamento di Applica');
    const stable = await client.getProject(projectId);
    await environment.stopWorkersGracefully();
    try {
      const command = { commandId: newCommandId(), excludedPaths: [EXCLUDED_PATH] };
      const apply = await client.applyRepositoryExclusions(projectId, command);
      await expect(client.applyRepositoryExclusions(projectId, command)).resolves.toEqual(apply);
      await expect(client.updateRepository(projectId, { commandId: newCommandId() })).rejects.toMatchObject({
        status: 409, code: 'conflict',
      });
      const pending = await client.getProject(projectId);
      expect(pending.repositorySource).toEqual(stable.repositorySource);
      expect(pending.repositoryUpdate).toMatchObject({ operation: 'exclusions', status: 'updating', updateId: apply.refs.repositoryImportId });
      await client.cancelRepositoryImport(projectId, { commandId: newCommandId() });
      const cancelled = await client.getProject(projectId);
      expect(cancelled.repositorySource).toEqual(stable.repositorySource);
      expect(cancelled.repositoryUpdate).toMatchObject({ status: 'cancelled', updateId: apply.refs.repositoryImportId });
      expect(targetRevisions(cancelled)).toEqual(targetRevisions(stable));
      expect(await wholeHistory(projectId)).toContain('repository_import_cancelled');
    } finally {
      await environment.startWorker();
    }
  }, 180_000);
});

describe('FIXG18 repository updates across consecutive copies', () => {
  async function readWhen<T>(read: () => Promise<T>, expected: T): Promise<void> {
    await expect.poll(read, { timeout: 60_000 }).toEqual(expected);
  }

  it('FIXG18 #1: renews a code target again before its removal is confirmed', async () => {
    const id = await approvedProject('Legame al codice senza citazione valida');
    git('rm', EXCLUDED_PATH);
    git('commit', '-m', 'remove the last citation');
    providerMode = 'exclusions';
    await client.updateRepository(id, { commandId: newCommandId() });
    await readWhen(async () => (await client.getProject(id)).roadmapPatch?.status, 'proposed');
    const before = await client.getProject(id);
    writeFileSync(join(source, 'unrelated.md'), 'Second update\n');
    git('add', '.');
    git('commit', '-m', 'next repository version');
    const sha = git('rev-parse', 'HEAD');
    await client.updateRepository(id, { commandId: newCommandId() });
    await readWhen(async () => (await client.getProject(id)).repositorySource?.snapshot.commit, sha);
    const after = await client.getProject(id);
    expect(targetRevisions(after)['obsolete-target']).not.toBe(targetRevisions(before)['obsolete-target']);
    expect(targetRevisions(after)['foundation-target']).toBe(targetRevisions(before)['foundation-target']);
    expect(after.roadmap?.proposal?.targetRevisionHistory).toEqual(expect.arrayContaining([expect.objectContaining({
      target: expect.objectContaining({ id: 'obsolete-target', revision: targetRevisions(before)['obsolete-target'] }),
    })]));
  }, 180_000);

  it('FIXG18 #2: reevaluates an unconfirmed repository patch on the next copy', async () => {
    const id = await approvedProject('Proposta da rileggere');
    providerMode = 'exclusions';
    await client.applyRepositoryExclusions(id, { commandId: newCommandId(), excludedPaths: [EXCLUDED_PATH] });
    await readWhen(async () => (await client.getProject(id)).roadmapPatch?.status, 'proposed');
    const first = await client.getProject(id);
    const firstPatch = first.roadmapPatch!;
    const command = await client.applyRepositoryExclusions(id, { commandId: newCommandId(), excludedPaths: [EXCLUDED_PATH, 'unrelated.md'] });
    await readWhen(async () => {
      const update = (await client.getProject(id)).repositoryUpdate;
      return update?.updateId === command.refs.repositoryImportId && update?.status === 'updated';
    }, true);
    await expect(client.confirmRoadmapPatch(id, { commandId: newCommandId(), workId: firstPatch.workId, expectedRoadmapVersion: first.roadmap!.version, expectedPatchVersion: firstPatch.version })).rejects.toMatchObject({ status: 409 });
    await readWhen(async () => {
      const patch = (await client.getProject(id)).roadmapPatch;
      return patch?.status === 'proposed' && patch.workId !== firstPatch.workId;
    }, true);
    const second = await client.getProject(id);
    await client.confirmRoadmapPatch(id, { commandId: newCommandId(), workId: second.roadmapPatch!.workId, expectedRoadmapVersion: second.roadmap!.version, expectedPatchVersion: second.roadmapPatch!.version });
    await readWhen(async () => (await client.getProject(id)).roadmapPatch?.status, 'applied');
  }, 180_000);

  async function historicalArtifact(id: string): Promise<StaticArtifact> {
    const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'changed', access: 'learner_request' });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Mostra il diagramma.' });
    await readWhen(async () => artifacts(await client.getProject(id)).find(({ status }) => status === 'ready')?.semanticSummary, 'Diagramma storico.');
    return artifacts(await client.getProject(id)).find(({ status }) => status === 'ready')!;
  }

  it('FIXG18 #3: a superseded artifact cannot publish when the held provider response arrives', async () => {
    const id = await approvedProject('Rigenerazione su due copie');
    const original = await historicalArtifact(id);
    expect(original.citations?.[0]?.path).toBe(artifactPath);
    const gate = { entered: false, release: Promise.withResolvers<void>() };
    heldArtifact = gate;
    providerMode = 'artifact-race';
    async function updateTo(marker: string) {
      writeFileSync(join(source, artifactPath), `export const factor = 3; // ${marker}\n`);
      git('add', '.');
      git('commit', '-m', marker);
      const sha = git('rev-parse', 'HEAD');
      await client.updateRepository(id, { commandId: newCommandId() });
      await readWhen(async () => (await client.getProject(id)).repositorySource?.snapshot.commit, sha);
    }
    try {
      await updateTo(ARTIFACT_B);
      await expect.poll(() => gate.entered, { timeout: 60_000 }).toBe(true);
      await updateTo(ARTIFACT_C);
    } finally {
      gate.release.resolve();
      heldArtifact = undefined;
    }
    await readWhen(async () => artifacts(await client.getProject(id)).some(({ status }) => status === 'ready'), true);
    const snapshot = await client.getProject(id);
    const ready = artifacts(snapshot).filter(({ status }) => status === 'ready');
    expect(ready.map(({ semanticSummary }) => semanticSummary)).toEqual(['Diagramma C.']);
    expect(ready[0]?.citations?.[0]).toMatchObject({
      snapshotId: snapshot.repositorySource?.snapshot.snapshotId, content: expect.stringContaining(ARTIFACT_C),
    });
  }, 180_000);

  it('FIXG18 #4: reports a historic citation move only on the transition where it occurred', async () => {
    const id = await approvedProject('Riferimento storico spostato');
    artifactPath = 'src/moving.ts';
    const original = await historicalArtifact(id);
    expect(original.citations?.[0]).toMatchObject({ path: artifactPath, startLine: 1 });
    writeFileSync(join(source, artifactPath), `// added\nexport function applyLag() { return '${MOVED_MARKER}'; }\n`);
    git('add', '.');
    git('commit', '-m', 'shift the historic citation');
    await client.updateRepository(id, { commandId: newCommandId() });
    await readWhen(async () => (await client.getProject(id)).repositoryUpdate?.status, 'updated');
    const before = await client.getRepositoryImportReport(id);
    expect(before.changeReport?.references).toEqual(expect.arrayContaining([expect.objectContaining({ status: 'moved', reference: { path: artifactPath, startLine: 1, endLine: 1 } })]));
    const receipt = await client.applyRepositoryExclusions(id, { commandId: newCommandId(), excludedPaths: ['unrelated.md'] });
    await readWhen(async () => {
      const update = (await client.getProject(id)).repositoryUpdate;
      return update?.updateId === receipt.refs.repositoryImportId && update?.status === 'updated';
    }, true);
    expect((await client.getRepositoryImportReport(id)).changeReport).toEqual({ previousSnapshotId: before.snapshotId, references: [] });
    expect(artifacts(await client.getProject(id)).find(({ artifactId }) => artifactId === original.artifactId)).toEqual(original);
  }, 180_000);

  it('FIX2G18: reports deletion of a renamed empty file even when another new file was not read', async () => {
    artifactPath = 'a.txt';
    wholeArtifactFile = true;
    writeFileSync(join(source, artifactPath), '');
    git('add', artifactPath);
    git('commit', '-m', 'add an empty cited file');
    const id = await approvedProject('Cancellazione di un file vuoto rinominato');
    const original = await historicalArtifact(id);
    const initialCopy = (await client.getRepositoryImportReport(id)).snapshotId;
    expect(original.citations?.[0]).toMatchObject({ path: 'a.txt', snapshotId: initialCopy, content: '', startLine: 1, endLine: 1 });

    async function updateCopy(message: string) {
      git('commit', '-m', message);
      const commit = git('rev-parse', 'HEAD');
      await client.updateRepository(id, { commandId: newCommandId() });
      await readWhen(async () => (await client.getProject(id)).repositorySource?.snapshot.commit, commit);
      return client.getRepositoryImportReport(id);
    }

    git('mv', 'a.txt', 'b.txt');
    writeFileSync(join(source, 'z.txt'), 'This file is not empty.\n');
    git('add', 'z.txt');
    const renamed = await updateCopy('rename the empty file and add an unrelated file');
    expect(renamed.changeReport).toEqual({ previousSnapshotId: initialCopy, references: [
      { status: 'renamed', reference: { path: 'a.txt', startLine: 1, endLine: 1 }, updatedReference: { path: 'b.txt', startLine: 1, endLine: 1 } },
    ] });
    expect(artifacts(await client.getProject(id)).find(({ artifactId }) => artifactId === original.artifactId)).toEqual(original);

    git('rm', 'b.txt');
    const deleted = await updateCopy('delete only the renamed empty file');
    expect(deleted.changeReport).toEqual({ previousSnapshotId: renamed.snapshotId, references: [
      { status: 'deleted', reference: { path: 'b.txt', startLine: 1, endLine: 1 } },
    ] });
  }, 180_000);
});

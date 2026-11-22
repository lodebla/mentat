// Acceptance test written by the orchestrator BEFORE the implementation of G17.
// Public API only (commands, project snapshot, event history); the controlled provider is the model boundary.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/G17.md. The behaviour asserted below must not get weaker.
//
// Assumptions to adapt (and log):
// - the explicit command is `POST /api/projects/:id/commands/update_repository` with `{ commandId }`
//   (SDK `updateRepository`); a different name or a richer body is fine;
// - previous and new commit, the reference and the outcome («Già aggiornato», missing reference) are readable
//   somewhere in the project snapshot; the test searches the serialized snapshot, not a precise field;
// - code-linked targets are the targets of concepts with `codeRefs`; their new revisions appear in
//   `roadmap.proposal.targets[].revision` and `roadmap.proposal.targetRevisionHistory`.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let root = '';
let source = '';
let performanceId = '';
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// `replica` is linked to the code, `base` is a general concept.
const proposal = () => ({
  version: '1',
  concepts: [
    { id: 'replica', title: 'Applicare il ritardo della replica', estimatedMinutes: 30, prerequisiteIds: ['base'], codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }] },
    { id: 'base', title: 'Latenza e tempo', estimatedMinutes: 25, prerequisiteIds: [] },
  ],
  targets: ['replica', 'base'].flatMap((conceptId) => [1, 2].map((n) => ({ id: `${conceptId}-${n}`, conceptId, revision: '1', statement: `${conceptId} obiettivo ${n}`, requiredLevel: 2 }))),
  performances: [{ id: performanceId, description: 'Modificare applyLag nel repository Replica', conceptIds: ['replica'] }],
});

const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'repo-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: JSON.stringify(proposal()) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"repo-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: source, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function commitFile(content: string, message: string): string {
  writeFileSync(join(source, 'src', 'replica.ts'), content);
  git('add', '-f', '.');
  git('commit', '-m', message);
  return git('rev-parse', 'HEAD');
}

async function updateRepository(projectId: string, commandId = newCommandId()): Promise<Response> {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/update_repository`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId }),
  });
}

function targetRevisions(snapshot: ProjectSnapshot): Record<string, string> {
  return Object.fromEntries((snapshot.roadmap?.proposal?.targets ?? []).map((target) => [target.id, target.revision]));
}

function supersededTargets(snapshot: ProjectSnapshot): string[] {
  return (snapshot.roadmap?.proposal?.targetRevisionHistory ?? []).map((entry) => entry.target.id).sort();
}

async function importedProject(reference?: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Replica', goal: { expectedKnowledge: 'Capire la latenza della replica', expectedCapabilities: 'Modificare applyLag nel repository Replica' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  performanceId = newCommandId();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Modificare applyLag nel repository Replica' }] });
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo', ...(reference === undefined ? {} : { reference }) });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  const proposed = await client.getProject(project.projectId);
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 30_000 }).toBe('approved');
  return project.projectId;
}

describe('G17 acceptance: the learner updates the repository and code-linked targets ask for reconfirmation', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g17-'));
    source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    git('init', '-b', 'main');
    git('config', 'user.email', 'fixture@example.test');
    git('config', 'user.name', 'Fixture');
    commitFile('export function applyLag(ms: number) {\n  return ms * 2;\n}\n', 'first');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Missing provider');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g17@example.test', username: 'learner', password: 'a-long-g17-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['roadmap_generator', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'repo-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
    if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('stays on the commit until asked, answers «Già aggiornato», then moves only code-linked targets to a new revision', async () => {
    git('checkout', '-q', 'main');
    const firstCommit = git('rev-parse', 'HEAD');
    const projectId = await importedProject();
    const approved = await client.getProject(projectId);
    expect(JSON.stringify(approved)).toContain(firstCommit);
    expect(targetRevisions(approved)).toEqual({ 'replica-1': '1', 'replica-2': '1', 'base-1': '1', 'base-2': '1' });

    // Same commit: «Già aggiornato», no new copy and no new revision.
    const sameCommit = await updateRepository(projectId);
    expect(sameCommit.ok).toBe(true);
    await expect.poll(async () => (await sameCommit.clone().text()) + JSON.stringify(await client.getProject(projectId)), { timeout: 30_000 }).toContain('Già aggiornato');
    const unchanged = await client.getProject(projectId);
    expect(targetRevisions(unchanged)).toEqual(targetRevisions(approved));
    expect(supersededTargets(unchanged)).toEqual([]);

    // A new commit on the branch is not picked up without an explicit command.
    const secondCommit = commitFile('export function applyLag(ms: number) {\n  return ms * 3;\n}\n', 'second');
    // Proving the absence of an automatic update needs real time: there is no event to await when nothing happens.
    const idle = Promise.withResolvers<void>();
    setTimeout(idle.resolve, 1_500);
    await idle.promise;
    const stillOld = await client.getProject(projectId);
    expect(JSON.stringify(stillOld)).not.toContain(secondCommit);
    expect(targetRevisions(stillOld)).toEqual(targetRevisions(approved));

    // Two concurrent updates produce at most one new copy and one revision per code-linked target.
    const [left, right] = await Promise.all([updateRepository(projectId), updateRepository(projectId)]);
    expect([left.status, right.status].some((status) => status >= 200 && status < 300)).toBe(true);
    for (const response of [left, right]) expect(response.status).not.toBeGreaterThanOrEqual(500);
    await expect.poll(async () => JSON.stringify(await client.getProject(projectId)), { timeout: 60_000 }).toContain(secondCommit);
    await expect.poll(async () => supersededTargets(await client.getProject(projectId)), { timeout: 60_000 }).toEqual(['replica-1', 'replica-2']);

    const updated = await client.getProject(projectId);
    // The learner sees the passage from the previous commit to the new one.
    expect(JSON.stringify(updated)).toContain(firstCommit);
    expect(JSON.stringify(updated)).toContain(secondCommit);
    const revisions = targetRevisions(updated);
    expect(revisions['replica-1']).not.toBe('1');
    expect(revisions['replica-2']).not.toBe('1');
    // General targets stay as they were.
    expect(revisions['base-1']).toBe('1');
    expect(revisions['base-2']).toBe('1');
    // The roadmap is still approved: the update is not a silent pedagogical rewrite.
    expect(updated.roadmap?.status).toBe('approved');
  }, 300_000);

  it('explains a missing reference and keeps the current copy and revisions', async () => {
    git('checkout', '-q', '-b', 'feature');
    const featureCommit = commitFile('export function applyLag(ms: number) {\n  return ms * 4;\n}\n', 'feature');
    git('checkout', '-q', 'main');
    const projectId = await importedProject('feature');
    const before = await client.getProject(projectId);
    expect(JSON.stringify(before)).toContain(featureCommit);

    git('branch', '-q', '-D', 'feature');
    const response = await updateRepository(projectId);
    expect(response.status).toBeLessThan(500);
    // The view explains why and names the reference, so the learner can choose another one.
    await expect.poll(async () => (await response.clone().text()) + JSON.stringify(await client.getProject(projectId)), { timeout: 30_000 }).toMatch(/feature/);
    const after = await client.getProject(projectId);
    expect(JSON.stringify(after)).toContain(featureCommit);
    expect(after.repositoryImport?.status).not.toBe('failed');
    expect(targetRevisions(after)).toEqual(targetRevisions(before));
    expect(supersededTargets(after)).toEqual([]);
  }, 300_000);
});

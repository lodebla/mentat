import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';
let root = '';
let invocations = 0;
let performanceId = '';
const queue: { name: string; args: unknown }[] = [];
let invalidReferences = false;
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};
const proposal = () => ({ version: '1', concepts: [
  { id: 'replica', title: 'Applicare il ritardo della replica', estimatedMinutes: 30, prerequisiteIds: ['base'], codeRefs: [
    { path: 'src/replica.ts', startLine: 1, endLine: 3 }, { path: 'replica-alias.ts', startLine: 2, endLine: 2 }, { path: 'src' },
    ...(invalidReferences ? [{ path: 'missing.ts' }, { path: 'node_modules/dep.js' }, { path: 'src/replica.ts', endLine: 99 }] : []),
  ] },
  { id: 'base', title: 'Latenza e tempo', estimatedMinutes: 25, prerequisiteIds: [] },
], targets: ['replica', 'base'].flatMap((conceptId) => [1, 2, 3].map((n) => ({ id: `${conceptId}-${n}`, conceptId, revision: '1', statement: `${conceptId} obiettivo ${n}`, requiredLevel: 2 }))),
performances: [{ id: performanceId, description: 'Modificare applyLag nel repository Replica', conceptIds: ['replica'] }] });
const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    invocations++;
    const call = queue.shift() ?? { name: 'propose_roadmap', args: proposal() };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'repo-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"repo-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});
let client: MentatClient;
beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g09-roadmap-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(join(source, 'src'), { recursive: true });
  mkdirSync(join(source, 'node_modules'), { recursive: true });
  writeFileSync(join(source, 'src', 'replica.ts'), 'export function applyLag(ms: number) {\n  return ms * 2;\n}\n');
  writeFileSync(join(source, 'node_modules', 'dep.js'), 'excluded-code');
  symlinkSync('src/replica.ts', join(source, 'replica-alias.ts'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.email', 'fixture@example.test'); git('config', 'user.name', 'Fixture'); git('add', '-f', '.'); git('commit', '-m', 'fixture');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing provider');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'roadmap-g09@example.test', username: 'learner', password: 'a-long-roadmap-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  for (const role of ['roadmap_generator', 'tutor'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'repo-model', endpointCredentialId: credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 120_000);
afterAll(async () => {
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT; else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
}, 60_000);
async function createProject() {
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Replica', goal: { expectedKnowledge: 'Capire la latenza della replica', expectedCapabilities: 'Modificare applyLag nel repository Replica' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status).toBe('ready');
  performanceId = newCommandId();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Modificare applyLag nel repository Replica' }] });
  return project.projectId;
}

it('does not generate code roadmaps before a failed first import succeeds', async () => {
  const projectId = await createProject();
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:missing' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
  const before = invocations;
  await expect(client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 })).rejects.toMatchObject({ status: 409 });
  expect(invocations).toBe(before);
  expect((await client.getProject(projectId)).roadmap).toBeNull();
}, 60_000);

it('explores the imported copy with the same tools and preserves verified file, folder and alias references', async () => {
  const projectId = await createProject();
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  queue.push({ name: 'list_files', args: { path: '' } }, { name: 'read_file', args: { path: 'src/replica.ts' } }, { name: 'search_code', args: { query: 'applyLag' } });
  const before = invocations;
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  const snapshot = await client.getProject(projectId);
  expect(invocations - before).toBe(4);
  expect(snapshot.goal).toEqual({ expectedKnowledge: 'Capire la latenza della replica', expectedCapabilities: 'Modificare applyLag nel repository Replica' });
  expect(snapshot.roadmap?.proposal?.performances[0]?.description).toBe('Modificare applyLag nel repository Replica');
  expect(snapshot.roadmap?.proposal?.concepts[0]?.codeRefs).toEqual([{ path: 'src/replica.ts', startLine: 1, endLine: 3 }, { path: 'replica-alias.ts', startLine: 2, endLine: 2 }, { path: 'src' }]);
  expect(snapshot.roadmap?.proposal?.concepts[1]?.codeRefs).toBeUndefined();
  expect(snapshot.roadmap?.issues).toEqual([]);
}, 90_000);

it('only removes nonexistent, excluded and out-of-bounds references at the final warned fallback', async () => {
  const projectId = await createProject();
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  invalidReferences = true;
  const before = invocations;
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
  invalidReferences = false;
  const snapshot = await client.getProject(projectId);
  expect(invocations - before).toBe(8);
  expect(snapshot.roadmap?.proposal?.concepts[0]?.codeRefs).toEqual([{ path: 'src/replica.ts', startLine: 1, endLine: 3 }, { path: 'replica-alias.ts', startLine: 2, endLine: 2 }, { path: 'src' }]);
  expect(snapshot.roadmap?.issues.filter((issue) => issue.code === 'invalid_code_reference')).toHaveLength(3);
  expect(snapshot.roadmap?.issues.every((issue) => issue.severity === 'warning')).toBe(true);
  const events = await client.getProjectEventHistory(projectId);
  expect(events.events.filter((event) => event.type === 'roadmap_generation_completed')).toHaveLength(1);
}, 90_000);

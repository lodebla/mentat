import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

let environment: TestEnvironment;
let root = '';
let cookie = '';
let performanceId = '';
const release = Promise.withResolvers<void>();
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8'); request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const roadmap = body.includes('"name":"propose_roadmap"');
    const name = roadmap ? 'propose_roadmap' : 'explain';
    const args = roadmap ? { version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `replica-${n}`, conceptId: 'replica', revision: '1', statement: `Replica ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Modificare il ritardo', conceptIds: ['replica'] }] }
      : body.includes('richiesta_riformulazione') ? { conceptId: 'replica', intent: 'Collegare la riga', presentation: { message: 'Qui il fattore è due.', codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }] } }
      : { conceptId: 'replica', intent: 'Comprendere', presentation: { message: 'Il modello inventa return ms * 3;', codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 2 }] } };
    const serialized = JSON.stringify(args);
    const split = roadmap || !serialized.includes('3;') ? serialized.length : serialized.indexOf('3;') + 2;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'repo-browser', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: serialized.slice(0, split) } }] }, finish_reason: null }] })}\n\n`);
    const finish = () => {
      if (!roadmap) response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'repo-browser', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: serialized.slice(split) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"repo-browser","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    };
    if (roadmap) finish(); else void release.promise.then(finish);
  });
});

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g12-browser-'));
  const source = join(root, 'learner', 'repo'); mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'replica.ts'), '\uFEFFexport function replicaLag(ms: number) {\r\n  return ms * 2 + 4193;\r\n}\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test'); git('add', '.'); git('commit', '-m', 'fixture');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const address = provider.address(); if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  // Its own instance: the learner has answered «Non ora» to the V10 box, as in the runner's instances, so the Tutor starts at once.
  await answerReturnPlanForNewAccounts(environment.databaseUrl);
  const authenticatedFetch: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers); if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie'); if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g12-browser@example.test', username: 'learner', password: 'a-long-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  for (const role of ['tutor', 'roadmap_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'repo-browser', endpointCredentialId: credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Citazioni Replica', goal: { expectedKnowledge: 'Latenza', expectedCapabilities: 'Modificare il ritardo' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status).toBe('completed');
  performanceId = newCommandId();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Modificare il ritardo' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: 1 });
  await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
});
test.afterAll(async () => {
  release.resolve(); await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT; else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

test('publishes numbered copy citations only after commit and opens the file reader', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await expect(chat.getByText('Il modello inventa return ms * 3;')).toBeVisible();
  await expect(chat.getByRole('region', { name: 'Citazioni dalla copia' })).toHaveCount(0);
  release.resolve();
  const citations = chat.getByRole('region', { name: 'Citazioni dalla copia' });
  await expect(citations).toBeVisible();
  await expect(citations.getByRole('listitem')).toHaveText(['export function replicaLag(ms: number) {', '  return ms * 2 + 4193;']);
  await expect(citations.locator('ol')).toHaveAttribute('start', '1');
  expect(await citations.textContent()).not.toMatch(/[\uFEFF\r]/);
  await reloadConversation(page);
  await expect(citations).toBeVisible();
  await chat.getByRole('button', { name: 'Riformula', exact: true }).click();
  const code = chat.getByRole('button', { name: 'mostrami il codice', exact: true });
  await expect(code).toBeVisible();
  await code.click();
  await expect(chat.getByText('↻ mostrami il codice', { exact: true })).toBeVisible();
  await expect(citations).toHaveCount(2);
  await reloadConversation(page);
  const variant = chat.locator('.tutor-entry').last();
  await expect(variant).toContainText('Riformulazione di: «Il modello inventa return ms * 3;»');
  await expect(variant.getByRole('listitem')).toHaveText(['  return ms * 2 + 4193;']);
  await expect(variant.locator('ol')).toHaveAttribute('start', '2');
  await variant.getByRole('link', { name: 'src/replica.ts:2' }).click();
  await expect(page.getByRole('heading', { name: 'src/replica.ts' })).toBeVisible();
  await expect(page.getByRole('listitem')).toContainText(['export function replicaLag(ms: number) {', 'return ms * 2 + 4193;', '}']);
});

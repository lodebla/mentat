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
let tutorCalls = 0;
const release = Promise.withResolvers<void>();
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8'); request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const roadmap = body.includes('"name":"propose_roadmap"');
    const reading = !roadmap && tutorCalls++ === 0;
    const name = roadmap ? 'propose_roadmap' : reading ? 'read_file' : 'ask';
    const args = roadmap ? { version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [], codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 2 }] }, { id: 'panoramica', title: 'Panoramica', estimatedMinutes: 20, prerequisiteIds: [] }], targets: ['replica', 'panoramica'].flatMap((conceptId) => [1, 2, 3].map((n) => ({ id: `${conceptId}-${n}`, conceptId, revision: '1', statement: `${conceptId} ${n}`, requiredLevel: 2 }))), performances: [{ id: performanceId, description: 'Modificare il ritardo', conceptIds: ['replica', 'panoramica'] }] }
      : reading ? { path: 'src/replica.ts' } : { conceptId: 'replica', intent: 'Comprendere', presentation: { message: 'Dove cambieresti il ritardo?' }, response: { kind: 'free_text' } };
    const send = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'repo-browser', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"repo-browser","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    };
    if (!roadmap && !reading) void release.promise.then(send); else send();
  });
});

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g09-browser-'));
  const source = join(root, 'learner', 'repo'); mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'replica.ts'), 'export const replicaLag = 20;\nexport const replicaRetry = 3;\nexport const replicaMax = 5;\n');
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g09-browser@example.test', username: 'learner', password: 'a-long-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  for (const role of ['tutor', 'roadmap_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'repo-browser', endpointCredentialId: credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Copia Replica', goal: { expectedKnowledge: 'Latenza', expectedCapabilities: 'Modificare il ritardo' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status).toBe('completed');
  writeFileSync(join(source, 'src', 'replica.ts'), 'export const replicaLag = 999;\n');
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

test('shows a repository read live, then compacts it into a persistent expandable summary', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  const starting = page.waitForResponse((response) => response.url().endsWith('/commands/start_tutor'));
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  expect(await (await starting).json()).toMatchObject({ status: 'accepted' });
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await expect(chat.getByText('Sto leggendo src/replica.ts…', { exact: true })).toBeVisible();
  await expect(chat.getByText('Dove cambieresti il ritardo?')).toHaveCount(0);
  release.resolve();
  await expect(chat.getByText('Dove cambieresti il ritardo?')).toBeVisible();
  await expect(chat.getByText('Sto leggendo src/replica.ts…')).toHaveCount(0);
  const summary = chat.locator('summary', { hasText: 'Ha letto 1 fonte' });
  await expect(summary).toBeVisible();
  await expect(chat.getByText('src/replica.ts', { exact: true })).toBeHidden();
  await summary.click(); await expect(chat.getByText('src/replica.ts', { exact: true })).toBeVisible();
  await summary.click(); await expect(chat.getByText('src/replica.ts', { exact: true })).toBeHidden();
  await reloadConversation(page);
  await expect(chat.locator('summary', { hasText: 'Ha letto 1 fonte' })).toBeVisible();
  await chat.locator('summary', { hasText: 'Ha letto 1 fonte' }).click();
  await expect(chat.getByText('src/replica.ts', { exact: true })).toBeVisible();
});

test('shows the code the roadmap ties to a concept, in the roadmap and in the node detail, and nothing for a concept without any', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  const roadmap = page.getByRole('region', { name: 'Roadmap per Copia Replica' });
  const references = roadmap.getByRole('region', { name: 'Riferimenti al codice' });
  await expect(references).toHaveCount(1);
  await expect(references.getByRole('link', { name: 'src/replica.ts:1–2' })).toHaveAttribute('href', /\/repository\?path=src%2Freplica\.ts#L1$/);

  const dialog = page.getByRole('dialog', { name: 'Vista della roadmap' });
  await page.getByRole('button', { name: /^Replica: / }).click();
  await expect(dialog.getByRole('region', { name: 'Riferimenti al codice' }).getByRole('link', { name: 'src/replica.ts:1–2' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Indietro', exact: true }).click();
  await page.getByRole('button', { name: /^Panoramica: / }).click();
  await expect(dialog.getByRole('heading', { name: 'Panoramica' })).toBeVisible();
  await expect(dialog.getByRole('region', { name: 'Riferimenti al codice' })).toHaveCount(0);

  await dialog.getByRole('button', { name: 'Indietro', exact: true }).click();
  await page.getByRole('button', { name: /^Replica: / }).click();
  await dialog.getByRole('link', { name: 'src/replica.ts:1–2' }).click();
  await expect(page).toHaveURL(/\/repository\?path=src%2Freplica\.ts#L1$/);
  await expect(page.getByRole('heading', { name: 'src/replica.ts' })).toBeVisible();
  await expect(page.locator('#L1')).toHaveText('export const replicaLag = 20;');
  await expect(page.locator('#L2')).toHaveText('export const replicaRetry = 3;');
  await expect(page.getByText('export const replicaLag = 999;', { exact: true })).toHaveCount(0);
});

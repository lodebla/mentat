import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from '@playwright/test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { answerReturnPlanForNewAccounts, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

const FUNCTION_NAME = 'applyReplicaLag_e2e';
let environment: TestEnvironment;
let client: MentatClient;
let projectId = '';
let root = '';
let cookie = '';
const performanceId = crypto.randomUUID();
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8'); request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: unknown }[] };
    const names = input.tools.map((tool) => tool.function.name);
    const last = input.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
    const text = typeof last === 'string' ? last : (last as { text?: string }[]).map((part) => part.text ?? '').join('');
    const data = (text.startsWith('{') ? JSON.parse(text) : {}) as { itemId?: string; level?: 1 | 2; difficultyBand?: string; draft?: object; repositoryReads?: unknown[] };
    const item = { itemId: data.itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: data.difficultyBand ?? 'intermediate', level: data.level ?? 1, type: 'multiple_choice',
      prompt: 'Dove succede? Il ritardo della replica viene applicato…', options: [
        { id: 'fn', text: `${FUNCTION_NAME}()`, correct: true, codeRef: { path: 'src/replica.ts', startLine: 1, endLine: 3 } },
        { id: 'readme', text: 'README.md', correct: false, codeRef: { path: 'README.md' } },
        { id: 'docs', text: 'docs', correct: false, codeRef: { path: 'docs' } },
      ], estimatedDurationSeconds: 30, version: 1, status: 'draft' };
    const [name, args]: [string, object] = names.includes('propose_roadmap') ? ['propose_roadmap', { version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [{ id: 't1', conceptId: 'replica', revision: '1', statement: 'Orientarsi nel codice della replica', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Leggere il codice', conceptIds: ['replica'] }] }]
      : names.includes('ask') ? ['ask', { conceptId: 'replica', intent: 'Orientarsi', presentation: { message: 'Esploriamo il codice.' }, response: { kind: 'free_text' } }]
      : names.includes('read_file') && !data.repositoryReads ? ['read_file', { path: 'src/replica.ts' }]
      : names.includes('submit_exercise_draft') ? ['submit_exercise_draft', { item }]
      : names.includes('submit_solver_feedback') ? ['submit_solver_feedback', { answer: 'fn', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }]
      : ['submit_exercise_decision', { decision: 'keep', rationale: 'Determinabile dal codice.', unresolvedSubstantialIssue: false, item: data.draft ?? item }];
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'g11', object: 'chat.completion.chunk', created: 1, model: 'g11', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"g11","object":"chat.completion.chunk","created":1,"model":"g11","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g11-browser-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(join(source, 'src'), { recursive: true }); mkdirSync(join(source, 'docs'), { recursive: true });
  writeFileSync(join(source, 'README.md'), '# Replica\n');
  writeFileSync(join(source, 'docs', 'guide.md'), '# Guida\n');
  writeFileSync(join(source, 'src', 'replica.ts'), `export function ${FUNCTION_NAME}(ms: number): number {\n  return ms * 2;\n}\n`);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test'); git('add', '.'); git('commit', '-m', 'fixture');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const address = provider.address(); if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  // Its own instance: the learner has answered «Non ora» to the V10 box, as in the runner's instances, so the Tutor starts at once.
  await answerReturnPlanForNewAccounts(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers); if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie'); if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g11-browser@example.test', username: 'learner', password: 'a-long-g11-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
  for (const role of ['tutor', 'roadmap_generator', 'exercise_generator', 'solver'] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: endpoint, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Dove succede nel browser', goal: { expectedKnowledge: 'Replica', expectedCapabilities: 'Orientarsi nel codice' } });
  projectId = project.projectId;
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status).toBe('completed');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere il codice' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.status === 'admitted'), { timeout: 30_000 }).toBe(true);
});

test.afterAll(async () => {
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.closeAllConnections(); provider.close(); await closed; }
  if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT; else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

test('«Dove succede?» offers verified function, file and folder options and the code corrects the choice', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  await expect(page.getByText('Esploriamo il codice.')).toBeVisible();
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  const panel = page.getByTestId('exercise-panel');
  await expect(panel.getByText('Dove succede? Il ritardo della replica viene applicato…')).toBeVisible();
  await expect(panel.getByText('src/replica.ts:1–3', { exact: true })).toBeVisible();
  await expect(panel.getByLabel('README.md')).toBeVisible();
  await expect(panel.getByLabel('docs')).toBeVisible();
  await panel.getByTestId('exercise-option-fn').check();
  await panel.getByRole('button', { name: 'Invia', exact: true }).click();
  await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
  await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
  await expect(panel.getByText('Corretta', { exact: true })).toBeVisible();
  await expect(panel.getByText(`Soluzione: ${FUNCTION_NAME}()`)).toBeVisible();
});

// FIXT13 finding 1: a visual of the revealed result carries the verified lines of the copy it cites (G12), shown after the choice.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

const MESSAGE = 'Prova a prevedere il ritardo.';
const QUESTION = 'Quanto ritardo aggiunge replicaLag?';
const options = ['Nessuno', 'Il doppio più una costante', 'Dieci volte'];
const diagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };

let environment: TestEnvironment;
let client: MentatClient;
let projectId = '';
let root = '';
let cookie = '';
const performanceId = crypto.randomUUID();
const previousRoot = process.env.MENTAT_REPOSITORY_ROOT;

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const names = (JSON.parse(body) as { tools: { function: { name: string } }[] }).tools.map((tool) => tool.function.name);
    const generator = names.includes('submit_artifact');
    const tutor = names.includes('explain');
    const name = generator ? 'submit_artifact' : tutor ? 'artifact' : 'propose_roadmap';
    const args = generator ? diagram
      : tutor ? { conceptId: 'replica', intent: 'Prevedere', presentation: { message: MESSAGE }, artifact: { type: 'predict', question: QUESTION, options, reveal: { text: 'Il ritardo è il doppio più 4193 ms.', artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica', codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 2 }] }] } } }
        : { version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `replica-${n}`, conceptId: 'replica', revision: '1', statement: `Replica ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Modificare il ritardo', conceptIds: ['replica'] }] };
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'fixt13', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-fixt13-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'replica.ts'), 'export function replicaLag(ms: number) {\n  return ms * 2 + 4193;\n}\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test'); git('add', '.'); git('commit', '-m', 'fixture');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixt13-browser@example.test', username: 'learner', password: 'a-long-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
  for (const role of ['tutor', 'roadmap_generator', 'artifact_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'fixt13', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Citazioni nel risultato', goal: { expectedKnowledge: 'Latenza', expectedCapabilities: 'Modificare il ritardo' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status).toBe('completed');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Modificare il ritardo' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: 1 });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  const focus = (await client.getProject(projectId)).focus;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Prevediamo.' });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
});

test.afterAll(async () => {
  await environment?.close();
  provider.closeAllConnections();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  if (previousRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT; else process.env.MENTAT_REPOSITORY_ROOT = previousRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

test('shows the cited lines of a visual of the result only after the choice, and keeps them after a reload', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  const block = chat.getByRole('group', { name: QUESTION });
  await expect(block).toBeVisible();
  // The visual of the result is prepared in the background, but nothing of it, citation included, is in the page yet.
  await expect.poll(async () => {
    const stored = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === MESSAGE)?.artifacts?.[0];
    return stored?.type === 'predict' ? stored.reveal : undefined;
  }).toBeUndefined();
  await expect(chat.getByRole('region', { name: 'Citazioni dalla copia' })).toHaveCount(0);

  await block.getByRole('radio', { name: options[1]! }).check();
  await block.getByRole('button', { name: 'Conferma la previsione' }).click();
  await expect.poll(async () => {
    const stored = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === MESSAGE)?.artifacts?.[0];
    const visual = stored?.type === 'predict' ? stored.reveal?.artifacts?.[0] : undefined;
    return visual ? { status: visual.status, citations: visual.citations?.map((citation) => citation.path) } : undefined;
  }, { timeout: 60_000 }).toEqual({ status: 'ready', citations: ['src/replica.ts'] });

  const result = block.getByRole('region', { name: 'Risultato' });
  await expect(result.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  const citations = result.getByRole('region', { name: 'Citazioni dalla copia' });
  await expect(citations).toBeVisible();
  await expect(citations.getByRole('listitem')).toHaveText(['export function replicaLag(ms: number) {', '  return ms * 2 + 4193;']);
  await reloadConversation(page);
  const reloaded = chat.getByRole('group', { name: QUESTION }).getByRole('region', { name: 'Risultato' }).getByRole('region', { name: 'Citazioni dalla copia' });
  await expect(reloaded).toBeVisible();
  await reloaded.getByRole('link', { name: 'src/replica.ts:1–2' }).click();
  await expect(page.getByRole('heading', { name: 'src/replica.ts' })).toBeVisible();
  await expect(page.getByRole('listitem')).toContainText(['export function replicaLag(ms: number) {', 'return ms * 2 + 4193;', '}']);
});

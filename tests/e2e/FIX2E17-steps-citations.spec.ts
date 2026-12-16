// FIX2E17: a visual inside a step of a steps block carries the verified lines of the copy it cites, as the visuals of a result do (FIXT13).
import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

const MESSAGE = 'Seguiamo la nota passo per passo.';
const NOTE = '# Appunti\nil ritardo vale ms * 3\nterza riga\n';
const diagram = { type: 'diagram', source: 'flowchart LR\n  nota[Nota] --> ritardo[Ritardo]', semanticSummary: 'La nota porta al ritardo.' };

let environment: TestEnvironment;
let client: MentatClient;
let projectId = '';
let cookie = '';
const performanceId = crypto.randomUUID();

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
      : tutor ? { conceptId: 'replica', intent: 'Spiegare', presentation: { message: MESSAGE }, artifact: { type: 'steps', steps: [
        { text: 'Leggi la riga dell’appunto.', artifacts: [{ type: 'diagram', goal: 'Mostrare il ritardo', codeRefs: [{ path: 'allegati/note.md', startLine: 2, endLine: 2 }] }] }, { text: 'Ora applicala.' }] } }
        : { version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `replica-${n}`, conceptId: 'replica', revision: '1', statement: `Replica ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Leggere gli appunti', conceptIds: ['replica'] }] };
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'fix2e17', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

test.beforeAll(async () => {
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix2e17-browser@example.test', username: 'learner', password: 'a-long-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId;
  for (const role of ['tutor', 'roadmap_generator', 'artifact_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'fix2e17', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Citazioni nei passi', goal: { expectedKnowledge: 'Latenza', expectedCapabilities: 'Leggere gli appunti' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere gli appunti' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: 1 });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  const focus = (await client.getProject(projectId)).focus;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Spiegami la nota a passi', attachments: [{ name: 'note.md', contentBase64: Buffer.from(NOTE).toString('base64') }] });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
});

test.afterAll(async () => {
  await environment?.close();
  provider.closeAllConnections();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
});

test('shows the cited lines of a visual inside a step of a steps block, and keeps them after a reload', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  const block = chat.getByRole('group', { name: 'Passo 1 di 2' });
  await expect(block).toBeVisible();
  await expect.poll(async () => {
    const stored = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === MESSAGE)?.artifacts?.[0];
    const visual = stored?.type === 'steps' ? stored.steps[0]?.artifacts?.[0] : undefined;
    return visual ? { status: visual.status, citations: visual.citations?.map((citation) => citation.path) } : undefined;
  }, { timeout: 60_000 }).toEqual({ status: 'ready', citations: ['allegati/note.md'] });

  await expect(block.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  const citations = block.getByRole('region', { name: 'Citazioni dalla copia' });
  await expect(citations).toBeVisible();
  await expect(citations.getByRole('listitem')).toHaveText(['il ritardo vale ms * 3']);
  await reloadConversation(page);
  await expect(chat.getByRole('group', { name: 'Passo 1 di 2' }).getByRole('region', { name: 'Citazioni dalla copia' })).toBeVisible();
});

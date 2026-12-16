import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from './support/audited-test';
import { openOnlyProject } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import type { StaticArtifact } from '../../packages/contract/src/index';

const performanceId = 'da574af6-3051-4f6d-bdd6-9935a4c877aa';
const diagram = { type: 'diagram', source: 'flowchart LR\n  Primario --> Replica', semanticSummary: 'Il primario invia le scritture.' };
const chart = {
  type: 'interactive_chart', semanticSummary: 'Il ritardo cresce con il carico.',
  source: JSON.stringify({
    params: [{ name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } }],
    data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }] },
    transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
    mark: 'line', encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 20] } } },
  }),
};
let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let projectId: string;
let chartRequested = false;
let nextTutorInput = '';
let listResult = '';
type ProviderMessage = { role: string; content: string | { text?: string }[] };
const provider = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk;
  const payload = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages?: ProviderMessage[] };
  const checking = payload.model === 'tutor' && body.includes('Verifica gli esiti già registrati');
  const listed = checking ? payload.messages?.findLast(({ role }) => role === 'tool')?.content : undefined;
  if (checking && !listed) nextTutorInput = body;
  if (listed) listResult = JSON.stringify(listed);
  const name = payload.model === 'roadmap_generator' ? 'propose_roadmap' : payload.model === 'artifact_generator' ? 'submit_artifact'
    : checking && !listed ? 'list_artifacts' : chartRequested && !checking ? 'artifact' : 'explain';
  if (!payload.tools.some((tool) => tool.function.name === name)) { response.writeHead(400).end(); return; }
  const args = name === 'propose_roadmap' ? {
    version: '1', concepts: [{ id: 'replica', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] }],
    targets: [{ id: 'lag', conceptId: 'replica', revision: '1', statement: 'Leggere il ritardo', requiredLevel: 2 }],
    performances: [{ id: performanceId, description: 'Leggere il flusso', conceptIds: ['replica'] }],
  } : name === 'submit_artifact' ? chartRequested ? chart : diagram
    : name === 'list_artifacts' ? { conceptId: 'replica' }
    : name === 'artifact' ? { conceptId: 'replica', intent: 'Esplorare', presentation: { message: 'Esploriamo il ritardo.' }, artifact: { type: 'interactive_chart', goal: 'Mostrare il ritardo rispetto al carico' } }
      : { conceptId: 'replica', intent: 'Spiegare', presentation: checking ? { message: 'Ho ricevuto gli esiti dei grafici.' }
        : { message: 'Seguiamo il flusso.', artifacts: [{ type: 'diagram', goal: 'Mostrare il flusso' }] } };
  const send = (delta: object, finish_reason: string | null) => response.write(`data: ${JSON.stringify({ id: 't20', object: 'chat.completion.chunk', created: 1,
    model: payload.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  send({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null);
  send({}, 'tool_calls');
  response.end('data: [DONE]\n\n');
});

async function getArtifact(kind: string): Promise<StaticArtifact | undefined> {
  return (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? [])
    .find((item): item is StaticArtifact => 'note' in item && item.type === kind);
}

test.beforeAll(async () => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening.');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const next = response.headers.get('set-cookie');
    if (next) cookie = next.split(';', 1)[0]!;
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 't20-browser@example.test', username: 'learner', password: 'a-t20-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  const endpoint = await client.saveInstanceCredential({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` });
  for (const role of ['roadmap_generator', 'artifact_generator', 'tutor'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Esiti dei grafici', goal: { expectedKnowledge: 'Capire il flusso', expectedCapabilities: 'Leggere il ritardo' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 15_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Leggere il flusso' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 15_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replica' });
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Mostrami il diagramma.' });
  await expect.poll(async () => (await getArtifact('diagram'))?.status, { timeout: 15_000 }).toBe('ready');
});

test.afterAll(async () => {
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
});

test('Segnala un diagramma e sostituisce automaticamente un grafico che non può essere disegnato', async ({ page }) => {
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  // Simulate a local renderer failing on the exact validated spec, without changing server state or its sanitized SVG.
  await page.addInitScript((chartSource) => {
    const parse = JSON.parse;
    JSON.parse = (value, reviver) => {
      if (value === chartSource) throw new SyntaxError('Chart renderer unavailable.');
      return parse(value, reviver);
    };
  }, chart.source);
  await openOnlyProject(page, environment.baseUrl!);
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  const chat = page.getByRole('region', { name: 'Conversazione di studio' });
  await expect(chat.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  await chat.getByRole('button', { name: 'Segnala', exact: true }).click();
  const form = chat.getByRole('form', { name: 'Segnala un artefatto' });
  await expect(form.getByRole('option', { name: 'Non funziona' })).toHaveCount(1);
  await form.getByLabel('Motivo').selectOption('wrong');
  await form.getByLabel('Nota facoltativa').fill('Direzione invertita.');
  await form.getByRole('button', { name: 'Invia segnalazione' }).click();
  await expect.poll(async () => (await getArtifact('diagram'))?.status).toBe('reported');
  await expect(chat.getByText('Grazie, non lo userò più', { exact: true })).toBeVisible();

  chartRequested = true;
  const { focus } = await client.getProject(projectId);
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Mostrami il grafico del ritardo.' });
  await expect.poll(async () => (await getArtifact('interactive_chart'))?.status, { timeout: 15_000 }).toBe('broken');
  await expect(chat.getByText('Il grafico non si è potuto mostrare.', { exact: true })).toBeVisible();
  await expect(chat.getByText(chart.semanticSummary, { exact: true })).toBeVisible();
  await expect(chat.getByRole('slider')).toHaveCount(0);

  const broken = (await getArtifact('interactive_chart'))!;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Verifica gli esiti già registrati.' });
  await expect.poll(() => nextTutorInput).toContain('browser_failure');
  const payload = JSON.parse(nextTutorInput) as { messages: ProviderMessage[] };
  const userMessage = payload.messages.find(({ role }) => role === 'user')!.content;
  const contextText = typeof userMessage === 'string' ? userMessage : userMessage.map(({ text }) => text ?? '').join('');
  const context = JSON.parse(contextText.split('\n')[1]!) as { esiti_artefatti: { artifactId: string; kind: string }[] };
  expect(context.esiti_artefatti.filter(({ artifactId }) => artifactId === broken.artifactId)).toEqual([
    expect.objectContaining({ kind: 'browser_failure', displayState: 'not_displayed', version: broken.artifactVersion }),
  ]);
  expect(context.esiti_artefatti).toContainEqual(expect.objectContaining({ kind: 'report', value: { reason: 'wrong', text: 'Direzione invertita.' } }));
  await expect.poll(() => listResult.length).toBeGreaterThan(0);
  expect(listResult).not.toContain(broken.artifactId);
});

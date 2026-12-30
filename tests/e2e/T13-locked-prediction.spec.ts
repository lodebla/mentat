import { createServer } from 'node:http';
import { once } from 'node:events';
import type { Locator, Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const REVEAL = 'La replica resta indietro di circa 200 ms.';
const options = ['Nessuno', 'Circa 200 ms', 'Diversi secondi'];
const diagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
const forbiddenDiagram = { type: 'diagram', source: 'flowchart LR\n  a[Primario] --> b[Replica]\n  click a "https://example.test/tracking"', semanticSummary: 'Diagramma con un collegamento esterno.' };
const chart = {
  type: 'interactive_chart',
  source: JSON.stringify({
    params: [{ name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } }],
    data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
    transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
    mark: 'line',
    encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 40] } } },
  }),
  semanticSummary: 'Il ritardo cresce con il carico.',
};

let generator: 'valid' | 'forbidden' | 'chart' = 'valid';
let generatorCalls = 0;
// One Tutor action per turn, taken in order.
const tutorActions: object[] = [];
const performanceId = crypto.randomUUID();
let client: MentatClient;
let projectId = '';
let cookie = '';
let origin = '';

const predictArgs = (message: string, question: string, reveal: object) => ({ conceptId: 'a', intent: 'Prevedere', presentation: { message }, artifact: { type: 'predict', question, options, reveal } });

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const names = (JSON.parse(body) as { tools: { function: { name: string } }[] }).tools.map((tool) => tool.function.name);
    const isGenerator = names.includes('submit_artifact');
    const isTutor = names.includes('explain');
    if (isGenerator) generatorCalls++;
    const name = isGenerator ? 'submit_artifact' : isTutor ? 'artifact' : 'propose_roadmap';
    const args = isGenerator ? (generator === 'chart' ? chart : generator === 'forbidden' ? forbiddenDiagram : diagram)
      : isTutor ? tutorActions.shift()
        : { version: '1', concepts: [{ id: 'a', title: 'Alfa', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [1, 2, 3].map((n) => ({ id: `a${n}`, conceptId: 'a', revision: '1', statement: `Alfa ${n}`, requiredLevel: 2 })), performances: [{ id: performanceId, description: 'Prevedere il ritardo', conceptIds: ['a'] }] };
    const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'browser-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

test.describe.configure({ mode: 'serial' });
test.beforeAll(async ({ baseURL }) => {
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string' || !baseURL) throw new Error('Missing browser harness');
  origin = baseURL;
  client = new MentatClient({ baseUrl: baseURL, fetch: async (input, init) => {
    const headers = new Headers(init?.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    cookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? cookie;
    return response;
  } });
  await client.bootstrap({ code: process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!, email: 't13-browser@example.test', birthYear: 1990, password: 'a-t13-browser-password' });
  const credential = await fetch(`${baseURL}/api/admin/credentials`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` }) });
  const { credentialId } = await credential.json() as { credentialId: string };
  for (const role of ['roadmap_generator', 'tutor', 'artifact_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'browser-model', endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Previsioni', goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Prevedere' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Prevedere il ritardo' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'a' });
});
test.afterAll(async () => { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; });

/** The Tutor answers the learner with the next scripted action; the block is a server fact before the browser is asked to show it. */
async function tutorShows(message: string): Promise<void> {
  const focus = (await client.getProject(projectId)).focus;
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: `Prevediamo: ${message}` });
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.text === message), { timeout: 30_000 }).toBe(true);
}

async function openChat(page: Page): Promise<Locator> {
  const [name, ...value] = cookie.split('=');
  await page.context().addCookies([{ name: name!, value: value.join('='), url: new URL(origin).origin }]);
  await page.goto('/');
  const telemetry = page.getByTestId('telemetry-choice-submit');
  if (await telemetry.isVisible()) await telemetry.click();
  // The project's link opens its conversation.
  await page.locator('[data-testid^="home-project-"]').click();
  return page.getByRole('region', { name: 'Conversazione di studio' });
}

async function revealed(message: string): Promise<{ type: string; status: string }[]> {
  const block = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === message)?.artifacts?.[0];
  return block?.type === 'predict' ? (block.reveal?.artifacts ?? []).map((artifact) => ({ type: artifact.type, status: artifact.status })) : [];
}

test('hides the result until the choice, locks the choice across a second tab and a reload, and reads the result with a text description on a narrow screen', async ({ page }) => {
  const message = 'Prima prova a prevedere.';
  const question = 'Quanto ritardo vedrà la replica? (diagramma)';
  generator = 'valid';
  tutorActions.push(predictArgs(message, question, { text: REVEAL, artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica' }] }));
  await tutorShows(message);
  const chat = await openChat(page);
  const block = chat.getByRole('group', { name: question });
  await expect(block).toBeVisible();
  await expect(block.getByRole('radio')).toHaveCount(3);
  // Nothing of the result is in the page before the choice, and the choice needs a confirmation.
  await expect(chat.getByText(REVEAL)).toHaveCount(0);
  await expect(chat.getByRole('img', { name: diagram.semanticSummary })).toHaveCount(0);
  await expect(block.getByRole('button', { name: 'Conferma la previsione' })).toBeDisabled();

  // Keyboard only: arrow to the second option, Tab to the confirmation, Enter.
  await block.getByRole('radio', { name: options[0]! }).focus();
  await page.keyboard.press('ArrowDown');
  await expect(block.getByRole('radio', { name: options[1]! })).toBeChecked();
  const recorded = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"choice":2') === true);
  await page.keyboard.press('Tab');
  await expect(block.getByRole('button', { name: 'Conferma la previsione' })).toBeFocused();
  await page.keyboard.press('Enter');
  expect((await recorded).status()).toBe(200);
  await expect(block.getByText('Previsione bloccata: hai scelto «Circa 200 ms».')).toBeVisible();
  // The checked diagram is a server fact; the page then shows it with the explanation.
  await expect.poll(() => revealed(message), { timeout: 30_000 }).toEqual([{ type: 'diagram', status: 'ready' }]);
  const result = block.getByRole('region', { name: 'Risultato' });
  await expect(result.getByText(REVEAL, { exact: true })).toBeVisible();
  await expect(result.getByRole('img', { name: diagram.semanticSummary })).toBeVisible();
  for (const option of options) await expect(block.getByRole('radio', { name: option })).toBeDisabled();
  await expect(block.getByRole('button', { name: 'Conferma la previsione' })).toHaveCount(0);

  // Another tab (here: the API) cannot change the stored choice.
  const entry = (await client.getProject(projectId)).conversation?.entries.find((item) => item.text === message);
  const stored = entry?.artifacts?.[0];
  if (!entry || stored?.type !== 'predict') throw new Error('The prediction block is missing.');
  const artifactId = stored.artifactId;
  await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), sessionId: entry.sessionId, artifactId, choice: 1 })).rejects.toMatchObject({ status: 409 });
  await reloadConversation(page);
  const reloaded = page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('group', { name: question });
  await expect(reloaded.getByText('Previsione bloccata: hai scelto «Circa 200 ms».')).toBeVisible();
  await expect(reloaded.getByRole('radio', { name: options[1]! })).toBeChecked();
  await expect(reloaded.getByRole('region', { name: 'Risultato' }).getByText(REVEAL, { exact: true })).toBeVisible();

  // The text description gives the same content without the graphic.
  const reloadedFigure = page.locator('figure.tutor-block').filter({ has: page.getByRole('group', { name: question }) });
  await reloadedFigure.getByText('Descrizione testuale').first().click();
  await expect(reloadedFigure.getByText(/Hai scelto: Circa 200 ms\. Risultato: La replica resta indietro/)).toBeVisible();
  await page.setViewportSize({ width: 360, height: 800 });
  expect((await reloadedFigure.boundingBox())!.width).toBeLessThanOrEqual(360);
});

test('keeps the prediction and the valid explanation when a visual of the result fails its checks, and shows its note only after the choice', async ({ page }) => {
  const message = 'Seconda previsione.';
  const question = 'Quanto ritardo vedrà la replica? (ripiego)';
  generator = 'forbidden';
  const callsBefore = generatorCalls;
  // A result text of its own: the first test already revealed REVEAL in the same conversation.
  const explanation = 'La spiegazione resta leggibile anche senza il diagramma.';
  tutorActions.push(predictArgs(message, question, { text: explanation, artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica' }] }));
  await tutorShows(message);
  const chat = await openChat(page);
  const block = chat.getByRole('group', { name: question });
  await expect(block).toBeVisible();
  // The generator tries three times and fails; none of it is visible before the choice.
  await expect.poll(() => generatorCalls - callsBefore, { timeout: 60_000 }).toBe(3);
  await expect(chat.getByText(/Prosegui con il testo|Sto preparando il diagramma/)).toHaveCount(0);
  await expect(chat.getByText(explanation)).toHaveCount(0);

  await block.getByRole('radio', { name: options[2]! }).check();
  await block.getByRole('button', { name: 'Conferma la previsione' }).click();
  await expect.poll(() => revealed(message), { timeout: 30_000 }).toEqual([{ type: 'diagram', status: 'fallback' }]);
  const result = block.getByRole('region', { name: 'Risultato' });
  await expect(block.getByText('Previsione bloccata: hai scelto «Diversi secondi».')).toBeVisible();
  await expect(result.getByText(explanation, { exact: true })).toBeVisible();
  await expect(result.getByText(/Prosegui con il testo/)).toBeVisible();
  await expect(chat.getByText('tracking')).toHaveCount(0);
});

test('opens the interactive chart of the result after the choice and restores its values after a reload', async ({ page }) => {
  const message = 'Terza previsione.';
  const question = 'Quanto ritardo vedrà la replica? (grafico)';
  generator = 'chart';
  tutorActions.push(predictArgs(message, question, { text: REVEAL, chart: { type: 'interactive_chart', goal: 'Mostrare come il ritardo cresce con il carico' } }));
  await tutorShows(message);
  const chat = await openChat(page);
  const block = chat.getByRole('group', { name: question });
  await expect(block).toBeVisible();
  await expect(chat.getByRole('slider')).toHaveCount(0);
  await block.getByRole('radio', { name: options[1]! }).check();
  await block.getByRole('button', { name: 'Conferma la previsione' }).click();
  await expect.poll(() => revealed(message), { timeout: 60_000 }).toEqual([{ type: 'interactive_chart', status: 'ready' }]);
  const slider = block.getByRole('slider', { name: /^carico/ });
  await expect(slider).toHaveValue('2');
  const saved = page.waitForResponse((response) => response.url().endsWith('/commands/record_artifact_interaction') && response.request().postData()?.includes('"carico":5') === true);
  await slider.focus();
  await page.keyboard.press('End');
  await expect(slider).toHaveValue('5');
  expect((await saved).status()).toBe(200);

  await reloadConversation(page);
  const reloaded = page.getByRole('region', { name: 'Conversazione di studio' }).getByRole('group', { name: question });
  await expect(reloaded.getByText('Previsione bloccata: hai scelto «Circa 200 ms».')).toBeVisible();
  await expect(reloaded.getByRole('slider', { name: /^carico/ })).toHaveValue('5');
});

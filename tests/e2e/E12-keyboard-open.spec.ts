import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/index';

const item = {
  itemId: 'e12-browser-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 3, type: 'open_short', prompt: 'Progetta una query che conservi clienti senza ordini: quale join useresti e perché?',
  referenceAnswer: 'Una LEFT JOIN conserva tutti i clienti e usa NULL per gli ordini assenti.',
  evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Descrive i NULL senza corrispondenza' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let provider: Server;
let endpoint = '';
const performanceId = crypto.randomUUID();

const tutorRequests: string[] = [];

test.beforeAll(async () => {
  provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input: { tools: { function: { name: string } }[] } = JSON.parse(body);
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      
      if (name === 'ask') tutorRequests.push(body);
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Applicare le join', requiredLevel: 3 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: tutorRequests.length === 1 ? 'Ragioniamo sulle join.' : 'Hai spiegato correttamente perché non perdi i clienti senza ordini.' }, response: { kind: 'free_text' } }
        : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: true, quote: 'Conserva le righe di sinistra' }, { id: 'c2', met: true, quote: 'senza corrispondenza, usando NULL a destra' }], misconceptions: [], flags: [] }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Scenario applicativo determinabile.', unresolvedSubstantialIssue: false, item };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e12', object: 'chat.completion.chunk', created: 1, model: 'e12', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e12","object":"chat.completion.chunk","created":1,"model":"e12","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  endpoint = `http://127.0.0.1:${address.port}/v1`;
});

test.afterAll(async () => {
  const closed = once(provider, 'close');
  provider.close();
  await closed;
});

test('open format: Shift+Enter breaks the line, Enter prepares, writing or clicking returns to editing, Ctrl+Enter sends and the outcome is announced in words', async ({ page }) => {
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill('e12-browser@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e12-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const configured = await page.evaluate(async (value) => {
    const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value }) });
    const { credentialId }: { credentialId: string } = await credential.json();
    const statuses = [];
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor', 'reviewer']) {
      const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
      statuses.push(result.status);
    }
    const disclosures: { role: string; disclosureId: string }[] = await (await fetch('/api/account/provider-disclosures')).json();
    for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
    return statuses;
  }, endpoint);
  expect(configured).toEqual([201, 201, 201, 201, 201]);
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL E12', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  // The code serves level 3 only after a level-2 pass, seeded before the server's fixed clock so it stays behind the exercise served next.
  await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', level: 2, at: new Date('2026-01-02T03:00:00.000Z') });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 3 });
  // The worker fills the pool on its own too, and the provider drafts one item id: which preparation admits it depends on their order.
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === item.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
  }, { timeout: 30_000 }).toBe('admitted');
  await reloadConversation(page);
  await expect(page.getByText('Ragioniamo sulle join.')).toBeVisible();
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const panel = page.getByTestId('exercise-panel');
  const prepared = panel.getByText('Pronta: premi Invio per inviare · Esc per modificare');
  const field = panel.getByTestId('exercise-open-answer');
  const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
  await expect(panel.getByRole('heading', { name: item.prompt })).toBeFocused();
  // Enter without an answer does nothing.
  await field.focus();
  await page.keyboard.press('Enter');
  await expect(prepared).toHaveCount(0);
  await expect(field).toHaveValue('');
  // Shift+Enter breaks the line and prepares nothing.
  await page.keyboard.type('Conserva le righe di sinistra');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('senza corrispondenza, usando NULL a destra');
  await expect(field).toHaveValue('Conserva le righe di sinistra\nsenza corrispondenza, usando NULL a destra');
  await expect(prepared).toHaveCount(0);
  // The first Enter prepares without saving; the content is intact.
  await page.keyboard.press('Enter');
  await expect(prepared).toBeVisible();
  await expect(field).toHaveValue('Conserva le righe di sinistra\nsenza corrispondenza, usando NULL a destra');
  expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  // New writing returns to editing, then Esc and a click do the same.
  await page.keyboard.type('!');
  await expect(prepared).toHaveCount(0);
  await expect(field).toHaveValue('Conserva le righe di sinistra\nsenza corrispondenza, usando NULL a destra!');
  await page.keyboard.press('Enter');
  await expect(prepared).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(prepared).toHaveCount(0);
  await expect(field).toHaveValue('Conserva le righe di sinistra\nsenza corrispondenza, usando NULL a destra!');
  await page.keyboard.press('Enter');
  await expect(prepared).toBeVisible();
  await field.click();
  await expect(prepared).toHaveCount(0);
  await expect(field).toHaveValue('Conserva le righe di sinistra\nsenza corrispondenza, usando NULL a destra!');
  // Ctrl+Enter sends at once.
  await page.keyboard.press('Control+Enter');
  await expect(panel.getByRole('group', { name: 'Quanto ti è sembrato difficile?' })).toBeFocused();
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).not.toBe('awaiting_answer');
  // The outcome is announced in words and receives focus.
  await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
  await expect(panel.getByTestId('exercise-announcement')).toHaveText('Esito pronto.');
  await expect(panel.getByRole('heading', { name: 'Corretta', exact: true })).toBeFocused();
  for (const button of await panel.getByRole('button').all()) {
    await expect(button).toHaveAttribute('data-testid', /.+/);
    expect((await button.getAttribute('aria-label')) ?? (await button.innerText())).not.toBe('');
  }
});

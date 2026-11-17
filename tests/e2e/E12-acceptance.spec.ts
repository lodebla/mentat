// Acceptance tests written by the orchestrator BEFORE the implementation of E12.
// Browser only, built on the E05 browser flow. The implementer may adapt names/fixtures (logging every change);
// the behaviour asserted below must not change.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test, type Page } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const item = { itemId: 'browser-e12', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };

async function administered(page: Page, email: string): Promise<{ client: MentatClient; projectId: string; close: () => Promise<void> }> {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'e05', object: 'chat.completion.chunk', created: 1, model: 'e05', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"e05","object":"chat.completion.chunk","created":1,"model":"e05","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e05-browser-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const configured = await page.evaluate(async (endpoint) => {
    const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
    const { credentialId } = await credential.json() as { credentialId: string };
    const statuses: number[] = [];
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor']) {
      const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
      statuses.push(result.status);
    }
    const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
    for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
    return statuses;
  }, `http://127.0.0.1:${address.port}/v1`);
  expect(configured).toEqual([201, 201, 201, 201]);
  const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
  const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL browser', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.[0]?.status).toBe('admitted');
  await page.reload();
  await page.getByRole('button', { name: 'Apri conversazione' }).click();
  await expect(page.getByLabel('Messaggio al Tutor')).toBeVisible();
  await expect(page.getByText('Parliamo delle join.')).toBeVisible();
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
  await expect(page.getByTestId('exercise-panel').getByText(item.prompt)).toBeVisible();
  return { client, projectId, close: async () => { const closed = once(provider, 'close'); provider.close(); await closed; } };
}

test('keyboard: Enter prepares without saving, Esc returns intact, the second Enter sends; focus moves to the difficulty group', async ({ page }) => {
  const { client, projectId, close } = await administered(page, 'e12-keys@example.test');
  try {
    const panel = page.getByTestId('exercise-panel');
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
    const option = panel.getByLabel('LEFT JOIN', { exact: true });
    // Without an answer Enter has no effect.
    await option.focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toHaveCount(0);
    await page.keyboard.press('Space');
    await expect(option).toBeChecked();
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toBeVisible();
    // Prepared is not saved on the server.
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await page.keyboard.press('Escape');
    await expect(panel.getByText('Pronta: premi Invio per inviare · Esc per modificare')).toHaveCount(0);
    await expect(option).toBeChecked();
    await option.focus();
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).not.toBe('awaiting_answer');
    // Focus goes to the difficulty group; every control has an accessible name and a test id.
    await expect(panel.getByRole('group', { name: /difficile/i })).toBeFocused();
    for (const button of await panel.getByRole('button').all()) {
      await expect(button).toHaveAttribute('data-testid', /.+/);
      expect((await button.getAttribute('aria-label')) ?? (await button.innerText())).not.toBe('');
    }
  } finally { await close(); }
});

test('phone: at 390×844 there is no horizontal scroll and the difficulty buttons are stacked at full width', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { close } = await administered(page, 'e12-phone@example.test');
  try {
    const panel = page.getByTestId('exercise-panel');
    await panel.getByLabel('LEFT JOIN', { exact: true }).check();
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    const group = panel.getByRole('group', { name: /difficile/i });
    const groupBox = (await group.boundingBox())!;
    const boxes = await Promise.all((await group.getByRole('button').all()).map(async (button) => (await button.boundingBox())!));
    expect(boxes.length).toBeGreaterThanOrEqual(3);
    for (const [index, box] of boxes.entries()) {
      expect(box.width).toBeGreaterThan(groupBox.width * 0.9);
      if (index > 0) expect(box.y).toBeGreaterThanOrEqual(boxes[index - 1]!.y + boxes[index - 1]!.height - 1);
    }
  } finally { await close(); }
});

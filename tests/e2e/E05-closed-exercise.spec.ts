import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const item = { itemId: 'browser-e05', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };

test('a pool exercise replaces the composer, requires difficulty and shows the original answer and solution', async ({ page }) => {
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
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('e05-browser@example.test');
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
    // The worker fills the pool on its own too, and the provider drafts one item id: which preparation admits it depends on their order.
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.status === 'admitted' && entry.itemId === item.itemId) ? 'admitted' : JSON.stringify(preparations.map(({ status, level, failure }) => ({ status, level, failure })));
    }, { timeout: 30_000 }).toBe('admitted');
    await page.reload();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect(page.getByLabel('Messaggio al Tutor')).toBeVisible();
    await expect(page.getByText('Parliamo delle join.')).toBeVisible();
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByText(item.prompt)).toBeVisible();
    await expect(page.getByLabel('Messaggio al Tutor')).toHaveCount(0);
    await expect(page.getByText('Parliamo delle join.')).toBeVisible();
    const focus = (await client.getProject(projectId)).focus;
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!,
      expectedActivationVersion: focus.activationVersion, text: 'Dimmi la risposta.' })).rejects.toMatchObject({ status: 409 });
    await expect(panel.getByRole('button', { name: 'Invia', exact: true })).toBeDisabled();
    await panel.getByLabel('LEFT JOIN', { exact: true }).check();
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    await expect(panel.getByText('Corretta', { exact: true })).toHaveCount(0);
    await page.reload();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect(panel.getByText('Quanto ti è sembrato difficile?')).toBeVisible();
    // A closed answer is graded by code in milliseconds, so the in-progress indicator may never be painted here:
    // tests/e2e/E09-open-reviewer.spec.ts asserts it while the reviewer is held.
    await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(panel.getByText('Corretta', { exact: true })).toBeVisible();
    await expect(panel.getByText('La tua risposta: LEFT JOIN')).toBeVisible();
    await expect(panel.getByText('Soluzione: LEFT JOIN')).toBeVisible();
    const snapshot = await client.getProject(projectId);
    expect(snapshot.exercises?.[0]).toMatchObject({ evidence: { recallOutcome: 'not_measured', fsrsRating: null } });
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

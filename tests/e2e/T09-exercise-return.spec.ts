import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const prompt = 'Quale join conserva tutte le righe a sinistra?';
const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt,
  options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 60, version: 1, status: 'draft' });

// Runs with coverage read from the facts (`specEnvironments` in packages/testing/src/run-playwright.ts): the Tutor first explains t1 and
// declares it, then the learner asks for an exercise with the composer button (TAUGHT).
test('a message written while the Tutor introduces an exercise waits «arriverà dopo l’esercizio» and returns with the Tutor comment on the outcome', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorBodies: string[] = [];
  const gate = Promise.withResolvers<void>();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      let name = names[0]!;
      let args: unknown;
      if (names.includes('ask')) {
        tutorBodies.push(body);
        if (tutorBodies.length === 1) {
          name = 'explain';
          args = { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Una LEFT JOIN conserva tutte le righe a sinistra.' }, targetIds: ['t1'] };
        } else if (tutorBodies.length === 2) {
          await gate.promise;
          name = 'exercise';
          args = { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message: 'Facciamo una prova.' } };
        } else {
          name = 'explain';
          args = { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Commento del Tutor sull’esito della prova.' } };
        }
      } else if (name === 'propose_roadmap') args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
      else {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        if (name === 'submit_exercise_draft') args = { item: itemFor((JSON.parse(text) as { itemId: string }).itemId) };
        else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else { const draft = (JSON.parse(text) as { draft: object }).draft; args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft }; }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 't09', object: 'chat.completion.chunk', created: 1, model: 't09', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"t09","object":"chat.completion.chunk","created":1,"model":"t09","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('t09-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t09-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL ritorno', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.some((entry) => entry.level === 1 && entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    // Opening the conversation starts the Tutor, which explains t1 and declares it.
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await reloadConversation(page);
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Una LEFT JOIN conserva tutte le righe a sinistra.')).toBeVisible();

    // The composer button asks for an exercise with an ordinary message; the Tutor's answer is held at the provider.
    const askExercise = page.getByRole('button', { name: 'Chiedi un esercizio', exact: true });
    await askExercise.focus();
    await page.keyboard.press('Enter');
    await expect(chat.getByText('Vorrei fare un esercizio.', { exact: true })).toBeVisible();
    await expect.poll(() => tutorBodies.length).toBe(2);
    expect(tutorBodies[1]).toContain('Vorrei fare un esercizio.');
    const composer = page.getByLabel('Messaggio al Tutor');
    await composer.fill('Una domanda per dopo la prova');
    await composer.press('Enter');
    await expect(chat.getByText('Una domanda per dopo la prova')).toBeVisible();
    gate.resolve();

    // The Tutor introduces the exercise: the pool item replaces the composer and the message announces its wait.
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByText(prompt)).toBeVisible();
    await expect(page.getByLabel('Messaggio al Tutor')).toHaveCount(0);
    await expect(chat.getByText('arriverà dopo l’esercizio', { exact: true })).toBeVisible();
    await reloadConversation(page);
    await expect(chat.getByText('arriverà dopo l’esercizio', { exact: true })).toBeVisible();
    expect(tutorBodies).toHaveLength(2);

    await panel.getByLabel('INNER JOIN', { exact: true }).check();
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(panel.getByText('Errata', { exact: true })).toBeVisible();

    // Back to the outcome: one Tutor turn takes the outcome and the waiting message together.
    await expect(chat.getByText('Commento del Tutor sull’esito della prova.')).toBeVisible();
    await expect(chat.getByText('arriverà dopo l’esercizio', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Messaggio al Tutor')).toBeVisible();
    expect(tutorBodies).toHaveLength(3);
    expect(tutorRequestContext(tutorBodies[2]!).evento).toMatchObject({ tipo: 'esito_esercizio', targetId: 't1', esercizio: { prompt }, esito: { risultato: 'fail' } });
    expect(tutorBodies[2]).toContain('Una domanda per dopo la prova');
  } finally {
    gate.resolve();
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

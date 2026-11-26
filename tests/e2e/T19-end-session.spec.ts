import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const prompt = 'Quale join conserva le righe a sinistra?';
const question = 'Quando useresti una join esterna?';

test('«Termina sessione» dal menu ⋯ chiede la scelta sull’esercizio aperto e mostra la scheda di chiusura senza punteggi', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const performanceId = crypto.randomUUID();
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      let args: object;
      if (input.model === 'roadmap_generator') {
        args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 'joins-target', conceptId: 'joins', revision: '1', statement: 'Spiegare le join esterne', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query SQL', conceptIds: ['joins'] }] };
      } else if (input.model === 'tutor') {
        name = 'ask';
        args = { conceptId: 'joins', intent: 'Sondare', presentation: { message: question }, response: { kind: 'free_text' } };
      } else if (input.model === 'solver') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else if (input.model === 'exercise_generator') {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const draft = JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId: string; targetId: string; targetRevision: string; difficultyBand: string; level: number; draft: object };
        args = name === 'submit_exercise_draft' ? { item: {
          itemId: draft.itemId, knowledgeTarget: draft.targetId, targetRevision: draft.targetRevision, memoryMeasurement: 'none',
          difficultyBand: draft.difficultyBand ?? 'intermediate', level: draft.level, type: 'multiple_choice', prompt,
          options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }],
          estimatedDurationSeconds: 45, version: 1, status: 'draft',
        } } : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft.draft };
      } else { response.writeHead(500); response.end(); return; }
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 't19', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('t19-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t19-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    const origin = new URL(page.url()).origin;
    const response = await page.request.put('/api/admin/credentials', { data: { kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` } });
    expect(response.ok()).toBe(true);
    const { credentialId } = await response.json() as { credentialId: string };
    const cookie = (await page.context().cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
    const client = new MentatClient({ baseUrl: origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const { role, disclosureId } of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role, disclosureId });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Chiudere una sessione SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const snapshot = () => client.getProject(projectId);
    const endedFacts = async () => (await client.getProjectEventHistory(projectId, undefined, 100)).events.filter((event) => event.type === 'session_ended');
    await expect.poll(async () => (await snapshot()).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query SQL' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await snapshot()).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await snapshot()).roadmap!.version });
    await expect.poll(async () => (await snapshot()).exercisePreparations?.some((entry) => entry.targetId === 'joins-target' && entry.level === 1 && entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    const { refs: { sessionId } } = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });

    await page.reload();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect.poll(async () => (await snapshot()).conversation?.entries.some(({ text }) => text === question) ?? false, { timeout: 30_000 }).toBe(true);
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'joins-target', level: 1 });
    await expect.poll(async () => (await snapshot()).exercises?.[0]?.phase).toBe('awaiting_answer');
    const exerciseId = (await snapshot()).exercises![0]!.exerciseId;

    // Closing the tab or reloading the app ends nothing: the session stays active and has no closure fact.
    await page.reload();
    expect((await snapshot()).focus.activeSessionId).toBe(sessionId);
    expect(await endedFacts()).toHaveLength(0);
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    const screen = page.getByRole('dialog', { name: 'Vista del percorso' });
    await expect(screen.getByText(prompt, { exact: true })).toBeVisible();

    const menu = screen.locator('header').getByRole('button', { name: 'Altre azioni della sessione' });
    await expect(menu).toBeInViewport();
    await menu.click();
    await screen.getByRole('button', { name: 'Termina sessione' }).click();
    const leaving = page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' });
    await expect(leaving.getByRole('button', { name: 'Torna all’esercizio' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(leaving).not.toBeVisible();
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect((await snapshot()).focus.activeSessionId).toBe(sessionId);
    expect(await endedFacts()).toHaveLength(0);

    await menu.click();
    await screen.getByRole('button', { name: 'Termina sessione' }).click();
    await leaving.getByRole('button', { name: 'Rispondo “Non lo so” e termino' }).click();
    await expect.poll(async () => (await snapshot()).focus.activeSessionId, { timeout: 30_000 }).toBeNull();
    const answered = await client.getExercise(projectId, exerciseId);
    expect(answered).toMatchObject({ answer: { kind: 'dont_know' } });
    expect(JSON.stringify(answered)).not.toContain('perceivedDifficulty');
    expect(await endedFacts()).toHaveLength(1);

    const card = screen.getByTestId('session-closure');
    await expect(card.getByRole('heading', { name: 'Sessione su Join terminata' })).toBeFocused();
    await expect(card.getByText('Spiegare le join esterne', { exact: false })).toBeVisible();
    await expect(card.getByRole('listitem').filter({ hasText: question }).first()).toBeVisible();
    await expect(card.getByText('Le ritrovi la prossima volta, nella conversazione di questo nodo.')).toBeVisible();
    await expect(card.getByText('Nessuna review pianificata per ora.')).toBeVisible();
    await expect(card).not.toContainText(/punteggio|punti|%|voto/i);
    await expect(card.getByRole('button', { name: 'Torna al progetto' })).toBeVisible();
    await card.getByRole('button', { name: 'Oggi' }).click();
    await expect(screen).not.toBeVisible();
    await expect(page.getByRole('region', { name: 'Oggi' }).getByRole('heading', { name: 'Oggi' })).toBeFocused();
    expect((await snapshot()).focus.activeSessionId).toBeNull();
  } finally {
    server.close();
  }
});

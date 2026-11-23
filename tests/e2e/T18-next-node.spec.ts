import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const prompt = 'Quale join conserva le righe a sinistra?';

test('su telefono «Prossimo nodo» mantiene la scelta del learner anche con una prova aperta', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 720 });
  const performanceId = crypto.randomUUID();
  const tutorCalls: string[] = [];
  let askChoice = false;
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => { body += chunk; });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      let args: object;
      if (input.model === 'roadmap_generator') {
        args = { version: '1', concepts: [
          { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
          { id: 'query', title: 'Query', estimatedMinutes: 25, prerequisiteIds: [] },
          { id: 'advanced', title: 'Join avanzate', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
        ], targets: ['joins', 'query', 'advanced'].map((conceptId) => ({ id: `${conceptId}-target`, conceptId, revision: '1', statement: `Spiegare ${conceptId}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query SQL', conceptIds: ['joins', 'query', 'advanced'] }] };
      } else if (input.model === 'tutor') {
        tutorCalls.push(body);
        name = askChoice ? 'ask' : 'next';
        args = askChoice
          ? { conceptId: 'advanced', intent: 'Verificare una frase', presentation: { message: 'Quale frase invita a continuare?' }, response: { kind: 'choice', options: ['Andiamo avanti', 'Rimaniamo qui'] } }
          : { reason: 'objective_met' };
        askChoice = false;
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
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 't18', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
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
    await page.getByLabel('Email').fill('t18-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t18-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    const origin = new URL(page.url()).origin;
    const request = page.request;
    const response = await request.put('/api/admin/credentials', { data: { kind: 'provider_endpoint', provider: 'openai-compatible', value: `http://127.0.0.1:${address.port}/v1` } });
    expect(response.ok()).toBe(true);
    const { credentialId } = await response.json() as { credentialId: string };
    const cookie = (await page.context().cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
    const client = new MentatClient({ baseUrl: origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    for (const role of ['roadmap_generator', 'exercise_generator', 'solver', 'tutor'] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const { role, disclosureId } of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role, disclosureId });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Studio SQL da telefono', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const snapshot = () => client.getProject(projectId);
    await expect.poll(async () => (await snapshot()).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query SQL' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await snapshot()).roadmap?.status, { timeout: 30_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await snapshot()).roadmap!.version });
    await expect.poll(async () => (await snapshot()).exercisePreparations?.some((entry) => entry.targetId === 'joins-target' && entry.level === 1 && entry.status === 'admitted'), { timeout: 60_000 }).toBe(true);
    const { refs: { sessionId } } = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await page.reload();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect.poll(async () => (await snapshot()).conversation?.nextStep?.proposal.kind).toBe('recommended_nodes');
    const screen = page.getByRole('dialog', { name: 'Vista del percorso' });
    const next = screen.locator('header').getByRole('button', { name: 'Prossimo nodo' });
    await expect(next).toBeInViewport();
    await expect(screen.getByText('Puoi continuare con un nodo consigliato.')).toBeVisible();

    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'joins-target', level: 1 });
    await expect.poll(async () => (await snapshot()).exercises?.[0]?.phase).toBe('awaiting_answer');
    const exerciseId = (await snapshot()).exercises![0]!.exerciseId;
    await expect(screen.getByText(prompt, { exact: true })).toBeVisible();
    const draftAnswer = screen.getByTestId('exercise-option-left');
    await draftAnswer.check();
    await next.click();
    const leaving = page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' });
    await expect(leaving.getByRole('button', { name: 'Torna all’esercizio' })).toBeFocused();
    await page.keyboard.press('Escape');
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    await expect(leaving).not.toBeVisible();
    await next.click();
    await leaving.getByRole('button', { name: 'Scegli un nodo e rispondi “Non lo so” al cambio' }).click();
    const nextRequests = async () => (await client.getProjectEventHistory(projectId, undefined, 100)).events.filter((event) => event.type === 'next_node_requested');
    await expect.poll(async () => (await nextRequests()).length).toBe(1);
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    expect((await snapshot()).focus.activeSessionId).toBe(sessionId);
    const chooser = screen.getByRole('region', { name: 'Scelta del prossimo nodo' });
    await expect(chooser.getByRole('button', { name: 'Query', exact: true })).toBeVisible();
    await expect(chooser.getByRole('button', { name: 'Join avanzate' })).toHaveCount(0);
    expect(tutorCalls).toHaveLength(1);

    // Cancel after visiting the chooser's map. An independent node change must ask again.
    await chooser.getByRole('button', { name: 'Scegli dalla mappa' }).click();
    await screen.getByRole('button', { name: 'Indietro', exact: true }).click();
    await chooser.getByRole('button', { name: 'Torna alla conversazione' }).click();
    await expect.soft(draftAnswer).toBeChecked();
    expect((await snapshot()).exercises?.[0]?.exerciseId).toBe(exerciseId);
    await screen.getByRole('button', { name: 'Indietro al progetto' }).click();
    await page.getByRole('list', { name: 'Nodi del percorso' }).getByRole('button', { name: 'Query: disponibile' }).click();
    await screen.getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(leaving.getByRole('button', { name: 'Rispondo “Non lo so” e cambio nodo' })).toBeVisible();
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect((await snapshot()).focus.activeSessionId).toBe(sessionId);
    await page.keyboard.press('Escape');
    await screen.getByRole('button', { name: 'Indietro', exact: true }).click();
    await page.getByRole('button', { name: 'Apri conversazione' }).click();
    let droppedConfirmation = false;
    await page.route('**/commands/next_node', async (route) => {
      const payload: unknown = route.request().postDataJSON();
      if (droppedConfirmation || !payload || typeof payload !== 'object' || !('dontKnowExerciseId' in payload)) return route.continue();
      droppedConfirmation = true;
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort('failed');
    });
    await next.click();
    await leaving.getByRole('button', { name: 'Scegli un nodo e rispondi “Non lo so” al cambio' }).click();
    await expect.poll(async () => (await nextRequests()).length).toBe(2);
    await expect(screen.getByText('Non è stato possibile aprire la scelta del nodo. Riprova.')).toBeVisible();
    await next.click();
    await expect(chooser.or(leaving)).toBeVisible();
    if (await leaving.isVisible()) {
      await leaving.getByRole('button', { name: 'Scegli un nodo e rispondi “Non lo so” al cambio' }).click();
    }
    await expect(chooser).toBeVisible();
    expect.soft(await nextRequests()).toHaveLength(2);
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });

    await chooser.getByRole('button', { name: 'Scegli dalla mappa' }).click();
    await screen.getByRole('button', { name: 'Join avanzate', exact: false }).click();
    await screen.getByRole('button', { name: 'Prosegui comunque' }).click();
    await expect.poll(async () => (await snapshot()).focus.sessions.find((session) => session.status === 'active')?.nodeId).toBe('advanced');
    const after = await snapshot();
    expect(after.focus.access.find((access) => access.conceptId === 'advanced')).toMatchObject({ mode: 'relaxed', reasons: [{ reason: 'learner_request', prerequisiteId: 'joins' }] });
    expect(after.focus.availability.every(({ learnedTargetCount }) => learnedTargetCount === 0)).toBe(true);
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ answer: { kind: 'dont_know' } });
    await expect(next).toBeInViewport();

    const newSession = after.focus.activeSessionId!;
    await expect.poll(async () => (await snapshot()).conversation?.nextStep).toBeDefined();
    askChoice = true;
    const composer = screen.getByLabel('Messaggio al Tutor');
    await composer.fill('Fammi una domanda sulla frase.');
    await screen.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect.poll(async () => (await snapshot()).conversation?.entries.at(-1)?.action).toBe('ask');
    const ask = (await snapshot()).conversation!.entries.at(-1)!;
    const prior = tutorCalls.length;
    await screen.getByRole('button', { name: 'Andiamo avanti', exact: true }).click();
    await expect.poll(async () => (await snapshot()).conversation?.status).toBe('idle');
    await expect.poll(async () => (await snapshot()).conversation?.entries.findLast(({ author }) => author === 'learner')?.text).toBe('Andiamo avanti');
    expect.soft((await snapshot()).conversation?.entries.findLast(({ author }) => author === 'learner')).toMatchObject({ sessionId: newSession, replyToEntryId: ask.entryId });
    expect.soft(tutorCalls).toHaveLength(prior + 1);
    await composer.fill('Andiamo avanti');
    await screen.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect.poll(async () => (await snapshot()).conversation?.nextStep?.reason).toBe('learner_request');
    expect.soft(tutorCalls).toHaveLength(prior + 1);
  } finally {
    server.closeAllConnections();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

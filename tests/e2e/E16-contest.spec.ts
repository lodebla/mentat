import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

// Level 1 is closed (a multiple choice); after a level-1 pass the code serves level 2, here a completion without options.
const itemFor = (itemId: string, level: number) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level, prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, estimatedDurationSeconds: 45, version: 1, status: 'draft',
  ...(level === 1
    ? { type: 'multiple_choice', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }] }
    : { type: 'completion', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'] }] }),
  artifacts: [{ type: 'diagram', goal: 'Mostrare le due tabelle', source: 'flowchart LR\n  Cliente --> Ordine', semanticSummary: 'Due tabelle collegate.' }] });

test('a pass contested after a later review stays visible, is excluded from the estimates and is replaced, without revoking anything', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  // The Tutor's return after each outcome is its only turn here: the second, after the second outcome, answers only once the learner is
  // writing a contestation.
  const returnGate = Promise.withResolvers<void>();
  let tutorTurns = 0;
  const hold = Promise.withResolvers<void>();
  let explanations = 0;
  const explanation = 'La parola «tutte» include anche le righe senza corrispondenza. Una INNER JOIN le scarta.';
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      if (name === 'ask') tutorTurns += 1;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; draft?: object } : {} as { itemId?: string; level?: number; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'explain_contestation' ? { message: ++explanations === 1 ? '\u200b' : explanation }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.itemId!, preparation.level ?? 1) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      const reply = () => {
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ id: 'e16', object: 'chat.completion.chunk', created: 1, model: 'e16', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"e16","object":"chat.completion.chunk","created":1,"model":"e16","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      };
      if (name === 'ask' && tutorTurns === 2) void returnGate.promise.then(reply);
      else if (name === 'explain_contestation' && explanations === 1) void hold.promise.then(reply);
      else reply();
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('e16-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-e16-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), scorePredictions: true, topic: 'SQL browser', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    // Two passes on the same target (level 1, then the level 2 the code serves next): the first is contested after the second.
    const ids: string[] = [];
    // Messages the Tutor wrote, not the hidden text of a reply still streaming.
    const tutorMessages = page.getByRole('paragraph').filter({ hasText: 'Parliamo delle join.' });
    for (let round = 0; round < 2; round += 1) {
      const level = round === 0 ? 1 : 2;
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level });
      // Fixed diagrams are checked in an isolated renderer for both draft and decision.
      await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.level === level && !ids.includes(entry.itemId ?? '')).map((entry) => entry.status),
        { timeout: 15_000 }).toContain('admitted');
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
      // The pool decides which ready item is administered: the item is read from the exercise itself.
      await expect.poll(async () => (await client.getProject(projectId)).exercises?.length).toBe(round + 1);
      const administered = (await client.getProject(projectId)).exercises![round]!;
      if (!('item' in administered) || !administered.item) throw new Error('The administered exercise carries no item.');
      ids.push(administered.item.itemId);
      if (round === 0) {
        await reloadConversation(page);
      }
      // The current exercise is the last panel; earlier outcomes sit in the collapsed history before it.
      const panel = page.getByTestId('exercise-panel').last();
      await expect(panel.getByText(`Domanda ${ids[round]}`)).toBeVisible();
      await expect(panel.getByRole('img', { name: 'Due tabelle collegate.' })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'La domanda non è chiara', exact: true })).toBeVisible();
      await expect(panel.getByRole('button', { name: 'Segnala', exact: true })).toHaveCount(0);
      await expect(panel.getByRole('button', { name: 'Aggiorna dati', exact: true })).toHaveCount(0);
      if (level === 1) await panel.getByLabel('LEFT JOIN', { exact: true }).check();
      else {
        await panel.getByLabel('Spazio s1').fill('LEFT JOIN');
        await panel.getByTestId('exercise-confidence').selectOption('80');
      }
      await panel.getByRole('button', { name: 'Invia', exact: true }).click();
      if (round === 0) await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
      await expect(panel.getByText('Corretta', { exact: true })).toBeVisible();
      // The return after the first outcome lands before the second exercise is given, so it stays above it.
      if (round === 0) await expect(tutorMessages).toHaveCount(1);
    }
    const learnedBefore = JSON.stringify((await client.getProject(projectId)).learning?.concessions);
    const accessBefore = JSON.stringify((await client.getProject(projectId)).focus.access);

    await page.getByTestId('exercise-history').getByRole('button', { name: /Esiti precedenti/ }).click();
    const firstPanel = page.getByTestId('exercise-history').getByTestId('exercise-panel');
    const secondPanel = page.getByTestId('exercise-panel').last();
    await firstPanel.getByRole('button', { name: 'Contesta il voto' }).click();
    const reason = firstPanel.getByTestId('exercise-contest-reason');
    const form = firstPanel.getByTestId('exercise-contest-form');
    await expect(reason).toBeVisible();
    expect.soft((await reason.boundingBox())!.width).toBeGreaterThanOrEqual((await form.boundingBox())!.width - 1);
    await firstPanel.getByLabel('Perché? (facoltativo)').fill('La domanda era ambigua');
    // The Tutor's return message lands below the outcome while the contestation is being written: the form keeps what was written.
    returnGate.resolve();
    await expect(tutorMessages).toHaveCount(2);
    await expect(firstPanel.getByLabel('Perché? (facoltativo)')).toHaveValue('La domanda era ambigua');
    await firstPanel.getByRole('button', { name: 'Invia contestazione' }).click();
    await expect(firstPanel.getByText('Contestato: non conta nelle stime; riceverai un altro esercizio su questo punto')).toBeVisible();
    const explanationPanel = firstPanel.getByTestId('exercise-contest-reply');
    await expect(explanationPanel).toContainText('Il Tutor sta preparando la spiegazione');
    await expect(explanationPanel).toContainText('La domanda era ambigua');
    await expect(secondPanel.getByTestId('exercise-contest-reply')).toHaveCount(0);
    hold.resolve();
    await expect(explanationPanel).toContainText('La contestazione resta valida');
    await explanationPanel.getByRole('button', { name: 'Richiedi di nuovo la spiegazione' }).press('Enter');
    await expect(explanationPanel.getByText(explanation)).toBeVisible();
    await expect(tutorMessages).toHaveCount(2);
    // The original answer and verdict stay on the card; the other card is untouched and can still be contested on its own.
    await expect(firstPanel.getByText('Corretta', { exact: true })).toBeVisible();
    await expect(firstPanel.getByRole('button', { name: 'Contesta il voto' })).toHaveCount(0);
    await expect(secondPanel.getByText('Contestato', { exact: false })).toHaveCount(0);
    await expect(secondPanel.getByRole('button', { name: 'Contesta il voto' })).toBeVisible();

    // One replacement is queued for the retired item; nothing acquired is revoked or invented.
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.replacesItemId === ids[0]).length).toBe(1);
    const after = await client.getProject(projectId);
    expect(after.exercisePreparations?.find((entry) => entry.itemId === ids[0])?.retirement).toMatchObject({ reason: 'contested' });
    expect(JSON.stringify(after.learning?.concessions)).toBe(learnedBefore);
    expect(JSON.stringify(after.focus.access)).toBe(accessBefore);
    // A reload shows the contestation from the persisted facts.
    await reloadConversation(page);
    await page.getByTestId('exercise-history').getByRole('button', { name: /Esiti precedenti/ }).click();
    await expect(page.getByTestId('exercise-history').getByText('Contestato: non conta nelle stime')).toBeVisible();
    await expect(explanationPanel.getByText(explanation)).toBeVisible();
    expect(explanations).toBe(2);
  } finally {
    hold.resolve();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

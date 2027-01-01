// TAUGHT in the browser, with coverage read from the facts (`specEnvironments` in packages/testing/src/run-playwright.ts): a target the
// Tutor has not explained has no «Inizia» in «Mettiti alla prova», which says the explanation comes first and offers «Lo so già», also
// while its item is still being prepared; a question of the Tutor that declares a target covers it only once the learner answers it
// (D27: neither an exercise answer nor the composer's exercise request is an answer; LEARNQA: a message sent with «Rispondi» is one at
// once, a typed one only when the Tutor's verdict confirms it), and the panel follows that message without a reload; the exercise started with «Lo so già» gets
// the Tutor's comment, during which nothing new starts and the panel and the composer button say why; the old «Esercizio pronto» card is
// gone; the composer button sends its request alone (no draft text, files or question being answered), and the explanation it gets opens
// the target's exercise in the open panel without a reload; on a phone the composer button keeps the send button in its row.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const prompt = 'Quale join conserva tutte le righe a sinistra?';
const itemFor = (itemId: string, knowledgeTarget: string) => ({ itemId, knowledgeTarget, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt,
  options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 60, version: 1, status: 'draft' });

test('«Lo so già» starts an exercise on a target not explained yet; the Tutor comments its outcome before the next one', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorBodies: string[] = [];
  const commentGate = Promise.withResolvers<void>();
  /** The explanation of t2 waits at the provider until the browser's project reads are held. */
  const explainGate = Promise.withResolvers<void>();
  /** The answer to the later message waits until the panel has caught up with the explanation of t2. */
  const laterGate = Promise.withResolvers<void>();
  /** The drafts of t3 are held at the provider: its item is being prepared for the whole test. */
  const t3Gate = Promise.withResolvers<void>();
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
        // The opening asks a question that declares t3 (it covers t3 only once the learner writes); the second turn is the comment of the
        // outcome, held at the provider (it leaves the question open); the third answers the exercise request by explaining t2 first, and
        // declares it.
        if (tutorBodies.length === 2) await commentGate.promise;
        if (tutorBodies.length === 3) await explainGate.promise;
        if (tutorBodies.length >= 4) await laterGate.promise;
        name = tutorBodies.length === 1 ? 'ask' : 'explain';
        args = tutorBodies.length === 1 ? { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Benvenuto: quale join usi di solito?' }, response: { kind: 'free_text' }, targetIds: ['t3'] }
          : tutorBodies.length === 2 ? { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Commento del Tutor sull’esito della prova.' }, targetIds: [] }
          : { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Prima vediamo la FULL JOIN.' }, targetIds: ['t2'] };
      } else if (name === 'propose_roadmap') args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: '1', statement: 'Usare la FULL JOIN', requiredLevel: 2 }, { id: 't3', conceptId: 'joins', revision: '1', statement: 'Scrivere una CROSS JOIN', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
      else {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        if (name === 'submit_exercise_draft') { const draft = JSON.parse(text) as { itemId: string; targetId: string }; if (draft.targetId === 't3') await t3Gate.promise; args = { item: itemFor(draft.itemId, draft.targetId) }; }
        else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else { const draft = (JSON.parse(text) as { draft: object }).draft; args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft }; }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'taught', object: 'chat.completion.chunk', created: 1, model: 'taught', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"taught","object":"chat.completion.chunk","created":1,"model":"taught","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    // A wide window docks «Mappa ed esercizi» beside the conversation, open while the exercise runs.
    await page.setViewportSize({ width: 1600, height: 900 });
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('taught-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-taught-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL prima la spiegazione', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => { const preparations = (await client.getProject(projectId)).exercisePreparations ?? []; return ['t1', 't2'].every((targetId) => preparations.some((entry) => entry.targetId === targetId && entry.level === 1 && entry.status === 'admitted')); }, { timeout: 60_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await reloadConversation(page);
    const chat = page.getByRole('region', { name: 'Conversazione di studio' });
    await expect(chat.getByText('Benvenuto: quale join usi di solito?')).toBeVisible();

    // A target nothing covered: no main action, the explanation comes first, «Lo so già» is the secondary way.
    const practice = page.getByTestId('study-practice');
    const goalT1 = practice.getByRole('listitem').filter({ hasText: 'Riconoscere le join' });
    await expect(practice.getByText(/un solo obiettivo, non l’intero nodo/)).toBeVisible();
    await expect(goalT1.getByTestId('practice-known-t1')).toHaveText('Lo so già, mettimi alla prova');
    await expect(goalT1.getByText('Livello 1 di 2 · Riconoscimento')).toBeVisible();
    await expect(goalT1.getByText('Prima la spiegazione: chiedila al Tutor.')).toBeVisible();
    await expect(practice.getByTestId('practice-start-t1')).toHaveCount(0);
    await expect(page.getByTestId('practice-offer')).toHaveCount(0);
    // A goal whose item is still being prepared and that nothing covered (the opening question declared it, but the learner has not
    // written yet): the same notice and «Lo so già», not a passive wait.
    const goalT3 = practice.getByRole('listitem').filter({ hasText: 'Scrivere una CROSS JOIN' });
    await expect(goalT3).toHaveAttribute('data-state', 'preparing');
    await expect(goalT3.getByText('Prima la spiegazione: chiedila al Tutor.')).toBeVisible();
    await expect(practice.getByTestId('practice-known-t3')).toBeVisible();
    await expect(goalT3.getByText('In preparazione…')).toHaveCount(0);
    await page.setViewportSize({ width: 360, height: 740 });
    const sections = page.getByRole('button', { name: 'Sezioni', exact: true });
    const toggle = page.getByTestId(`study-side-toggle-${projectId}`);
    await sections.click();
    await toggle.click();
    await expect(page.getByTestId(`study-side-close-${projectId}`)).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(sections).toBeFocused();
    await sections.click();
    await toggle.click();
    await practice.getByRole('button', { name: 'Lo so già, mettimi alla prova: Riconoscere le join' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some((exercise) => exercise.phase === 'awaiting_answer')).toBe(true);

    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByText(prompt)).toBeVisible();
    await expect(practice).toHaveCount(0);
    await expect(panel.getByRole('heading', { level: 3 }).first()).toBeFocused();
    await panel.getByLabel('LEFT JOIN', { exact: true }).check();
    await page.setViewportSize({ width: 1600, height: 900 });
    await panel.getByRole('button', { name: 'Invia', exact: true }).click();
    await panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(panel.getByText('Corretta', { exact: true })).toBeVisible();
    await expect(panel.getByText('Hai superato il livello 1. Per completare questo obiettivo serve il livello 2.')).toBeVisible();

    // The Tutor comments the outcome: meanwhile no new exercise starts, and the panel and the composer button say why.
    await expect.poll(() => tutorBodies.length, { timeout: 60_000 }).toBe(2);
    // The context carries the outcome as the turn's event: this exercise, passed.
    const evento = tutorRequestContext(tutorBodies[1]!).evento;
    expect(evento).toMatchObject({ tipo: 'esito_esercizio', targetId: 't1', esercizio: { prompt }, esito: { risultato: 'pass' } });
    await expect(practice.getByRole('status').filter({ hasText: 'Il Tutor sta commentando la tua risposta.' })).toBeVisible();
    await expect(page.getByTestId('tutor-ask-exercise')).toBeDisabled();
    await expect(page.getByTestId('tutor-ask-exercise')).toHaveAccessibleName('Chiedi un esercizio: il Tutor sta commentando la tua risposta');
    commentGate.resolve();
    await expect(chat.getByText('Commento del Tutor sull’esito della prova.')).toBeVisible();
    await expect(practice.getByText('Il Tutor sta commentando la tua risposta.')).toHaveCount(0);
    await expect(page.getByTestId('tutor-ask-exercise')).toBeEnabled();
    // The pass covers t1: the explanation is no longer asked first.
    await expect(goalT1.getByText('Prima la spiegazione: chiedila al Tutor.')).toHaveCount(0);
    await expect(practice.getByTestId('practice-known-t1')).toHaveCount(0);
    await expect(goalT1.getByText('Livello 2 di 2 · Richiamo')).toBeVisible();
    expect(tutorBodies).toHaveLength(2);
    // The exercise answer is no reply to the opening question: t3 still asks for the explanation first.
    await expect(practice.getByTestId('practice-known-t3')).toBeVisible();

    // The composer button asks for an exercise on its own: with a draft, a file and the open question chosen for the reply, its request
    // carries none of them, and the draft and the file stay. The Tutor explains t2 first and declares it, and the open panel offers t2's
    // exercise without a reload, even when a later event overtakes the project read the explanation started.
    await expect(practice.getByTestId('practice-known-t2')).toBeVisible();
    const composer = page.getByLabel('Messaggio al Tutor');
    await composer.fill('Una bozza da finire');
    await page.getByTestId('tutor-attachments').setInputFiles({ name: 'appunti.txt', mimeType: 'text/plain', buffer: Buffer.from('SELECT * FROM a LEFT JOIN b ON a.id = b.id;') });
    await chat.getByRole('button', { name: 'Rispondi alla domanda: Benvenuto: quale join usi di solito?' }).click();
    await expect(page.getByLabel('Domanda a cui rispondi')).toBeVisible();
    const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().includes('/commands/send_tutor_message'));
    await page.getByTestId('tutor-ask-exercise').click();
    // The opening question is still open: the button asks first (DOCK), and the request leaves once confirmed.
    await page.getByTestId('tutor-exercise-confirm-send').click();
    const command = (await sent).postDataJSON() as Record<string, unknown>;
    expect(command.text).toBe('Vorrei fare un esercizio.');
    expect(command).not.toHaveProperty('attachments');
    expect(command).not.toHaveProperty('replyToEntryId');
    await expect(chat.getByText('Vorrei fare un esercizio.', { exact: true })).toBeVisible();
    // The composer's exercise request answers no question: t3 still asks for the explanation first.
    await expect(practice.getByTestId('practice-known-t3')).toBeVisible();
    await expect(composer).toHaveValue('Una bozza da finire');
    await expect(practice.getByTestId('practice-known-t2')).toBeDisabled();
    await expect(practice.getByRole('status').filter({ hasText: 'Il Tutor sta rispondendo.' })).toBeVisible();
    await expect(page.getByLabel('File da inviare').getByText('appunti.txt')).toBeVisible();
    // The browser's project reads are answered with what the server said when they were made, but only once released.
    const release = Promise.withResolvers<void>();
    let held = 0;
    let holding = true;
    await page.route(`**/api/projects/${projectId}`, async (route) => {
      if (!holding || route.request().method() !== 'GET') { await route.continue(); return; }
      const response = await route.fetch();
      held += 1;
      await release.promise;
      await route.fulfill({ response });
    });
    explainGate.resolve();
    await expect(chat.getByText('Prima vediamo la FULL JOIN.')).toBeVisible();
    await expect.poll(() => held).toBeGreaterThan(0);
    // A later learner message moves the shown conversation past the read the explanation started. It answers the opening question as
    // «Rispondi» does, with the question it replies to: a typed message alone would wait for the Tutor's verdict.
    const focus = (await client.getProject(projectId)).focus;
    const opening = (await client.getProject(projectId)).conversation!.entries.find((entry) => entry.text === 'Benvenuto: quale join usi di solito?')!;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Di solito uso la LEFT JOIN.', replyToEntryId: opening.entryId });
    await expect(chat.getByText('Di solito uso la LEFT JOIN.', { exact: true })).toBeVisible();
    await expect(practice.getByTestId('practice-known-t2')).toBeVisible();
    await expect(practice.getByTestId('practice-known-t3')).toBeVisible();
    holding = false;
    release.resolve();
    await expect(practice.getByTestId('practice-start-t2')).toBeVisible();
    await expect(practice.getByTestId('practice-known-t2')).toHaveCount(0);
    // That message answered the opening question: t3 is covered now, without a reload, and waits for its item.
    await expect(goalT3.getByText('In preparazione…')).toBeVisible();
    await expect(practice.getByTestId('practice-known-t3')).toHaveCount(0);

    // On a phone the composer button sits in the row with the send button, which stays visible.
    await page.setViewportSize({ width: 360, height: 740 });
    const ask = await page.getByTestId('tutor-ask-exercise').boundingBox();
    const send = await page.getByTestId('tutor-send').boundingBox();
    expect(ask && send).toBeTruthy();
    expect(send!.x + send!.width).toBeLessThanOrEqual(360);
    expect(Math.abs((ask!.y + ask!.height) - (send!.y + send!.height))).toBeLessThan(12);

    laterGate.resolve();
    await page.setViewportSize({ width: 1600, height: 900 });
    const otherTrial = practice.getByTestId('practice-start-t2');
    await expect(otherTrial).toBeEnabled();
    const booked = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't3' });
    expect(booked.status).toBe('accepted');
    await page.reload();
    await expect(practice.getByText('Sto preparando la prova. Si aprirà nella chat.')).toBeVisible();
    await expect(otherTrial).toBeDisabled();
    await expect(page.getByTestId('tutor-ask-exercise')).toBeDisabled();
    await composer.fill('/practice CROSS JOIN');
    await expect(page.getByTestId('tutor-send')).toBeDisabled();
  } finally {
    commentGate.resolve();
    explainGate.resolve();
    laterGate.resolve();
    t3Gate.resolve();
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

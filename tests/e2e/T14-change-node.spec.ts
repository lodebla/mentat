import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openTab, reloadConversation } from '../../packages/testing/src/browser';

const prompt = 'Quale join conserva tutte le righe a sinistra?';
const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt,
  options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 60, version: 1, status: 'draft' });

test('a node change meets an unanswered exercise: the window opens without recording anything, Esc and «Torna all’esercizio» stay, «Non lo so» changes node', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorBodies: string[] = [];
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      let name = names[0]!;
      let args: unknown;
      if (names.includes('ask')) {
        tutorBodies.push(body);
        if (tutorBodies.length === 1) {
          name = 'exercise';
          args = { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message: 'Facciamo una prova.' } };
        } else {
          name = 'explain';
          args = { conceptId: 'subquery', intent: 'Introdurre', presentation: { message: 'Passiamo alle subquery.' } };
        }
      } else if (name === 'propose_roadmap') args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Riconoscere le subquery', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }] };
      else {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        if (name === 'submit_exercise_draft') args = { item: itemFor((JSON.parse(text) as { itemId: string }).itemId) };
        else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else { const draft = (JSON.parse(text) as { draft: object }).draft; args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft }; }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 't14', object: 'chat.completion.chunk', created: 1, model: 't14', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"t14","object":"chat.completion.chunk","created":1,"model":"t14","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('t14-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t14-browser-password');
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
    // Opening the conversation starts the Tutor, which introduces an exercise nobody has answered.
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await reloadConversation(page);
    const panel = page.getByTestId('exercise-panel');
    await expect(panel.getByText(prompt)).toBeVisible();
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
    const state = async () => ({ phase: (await client.getExercise(projectId, exerciseId)).phase, active: (await client.getProject(projectId)).focus.sessions.filter((session) => session.status === 'active').map((session) => session.nodeId) });
    expect(await state()).toEqual({ phase: 'awaiting_answer', active: ['joins'] });

    const leave = page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' });
    const askToChange = async () => {
      await page.getByRole('button', { name: 'Subquery: disponibile' }).click();
      await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    };

    // Opening the window records nothing; «Torna all’esercizio» holds the focus and Esc leads to it.
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await askToChange();
    await expect(leave).toBeVisible();
    await expect(leave.getByRole('button', { name: 'Torna all’esercizio' })).toBeFocused();
    expect(await state()).toEqual({ phase: 'awaiting_answer', active: ['joins'] });
    await page.keyboard.press('Escape');
    await expect(leave).toHaveCount(0);
    expect(await state()).toEqual({ phase: 'awaiting_answer', active: ['joins'] });
    const screen = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await expect(screen.getByText(prompt)).toBeVisible();
    await screen.getByRole('button', { name: 'Indietro', exact: true }).click();

    // The explicit choice: only «Non lo so» is recorded, and the chat moves to the new node (ONECHAT).
    await page.getByRole('button', { name: 'Subquery: disponibile' }).click();
    await askToChange();
    await expect(leave).toBeVisible();
    await leave.getByRole('button', { name: 'Rispondo “Non lo so” e cambio nodo' }).click();
    await expect.poll(async () => (await state()).active).toEqual(['subquery']);
    const exercise = await client.getExercise(projectId, exerciseId);
    expect(exercise).toMatchObject({ answer: { kind: 'dont_know' } });
    expect(JSON.stringify(exercise)).not.toMatch(/perceivedDifficulty"\s*:\s*"(easy|right|hard)/);
    await expect(page.getByText('Ora stai studiando «Subquery».').first()).toBeVisible();
    const chat = (await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === activation.refs.sessionId);
    expect(chat).toMatchObject({ status: 'active', nodeId: 'subquery', nodes: ['joins', 'subquery'] });

    // «Roadmap» leads from the study of the new node back to the project page.
    await screen.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect(screen).toBeHidden();
    const sentIds: string[] = [];
    let loseReply = true;
    await page.route('**/commands/activate_session', async (route) => {
      const payload: unknown = route.request().postDataJSON();
      if (!payload || typeof payload !== 'object' || !('commandId' in payload) || typeof payload.commandId !== 'string') throw new Error('Missing activation commandId');
      sentIds.push(payload.commandId);
      if (!loseReply) return route.continue();
      loseReply = false;
      const committed = await route.fetch();
      expect(committed.ok()).toBe(true);
      await route.abort('failed');
    });
    const version = (await client.getProject(projectId)).focus.activationVersion;
    await openTab(page, 'Sessioni');
    await page.getByText('Attiva un nodo per identificativo').click();
    const activate = page.getByTestId(`activate-node-${projectId}`);
    await page.getByLabel('ID del nodo per SQL ritorno').fill('joins');
    await activate.click();
    await expect.poll(async () => (await client.getProject(projectId)).focus.activationVersion).toBe(version + 1);
    await expect(page.getByTestId(`activation-version-${projectId}`)).toHaveText(String(version + 1));
    await expect(activate).toBeEnabled();
    await expect.soft(page.getByText('Ora stai studiando «Join».').first()).toBeVisible();
    await activate.click();
    await expect.poll(() => sentIds.length).toBe(2);
    await expect(activate).toBeEnabled();
    expect(sentIds[1]).toBe(sentIds[0]);
    expect((await client.getProject(projectId)).focus.activationVersion).toBe(version + 1);

    // Lose a second reply, then let another tab change the active node before retrying the form.
    loseReply = true;
    await page.getByLabel('ID del nodo per SQL ritorno').fill('subquery');
    await activate.click();
    await expect(page.getByTestId(`activation-version-${projectId}`)).toHaveText(String(version + 2));
    await expect(activate).toBeEnabled();
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: version + 2, nodeId: 'joins' });
    await expect(page.getByTestId(`activation-version-${projectId}`)).toHaveText(String(version + 3));
    await activate.click();
    await expect.poll(() => sentIds.length).toBe(4);
    expect.soft(sentIds[3]).not.toBe(sentIds[2]);
    await expect.soft.poll(async () => (await client.getProject(projectId)).focus.activationVersion, { timeout: 2500 }).toBe(version + 4);
    await page.unroute('**/commands/activate_session');

    // Start from Join regardless of the preceding assertion. Simulate a dropped HTTP response, then
    // commit precisely that request through the API so the detail receives the matching SSE after the catch.
    const live = (await client.getProject(projectId)).focus;
    if ((await state()).active[0] !== 'joins') {
      await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: live.activationVersion, nodeId: 'joins' });
      await expect(page.getByTestId(`activation-version-${projectId}`)).toHaveText(String(live.activationVersion + 1));
    }
    const delayed = Promise.withResolvers<Parameters<MentatClient['activateSession']>[1]>();
    await page.route('**/commands/activate_session', async (route) => {
      delayed.resolve(route.request().postDataJSON() as Parameters<MentatClient['activateSession']>[1]);
      await route.abort('failed');
    });
    await openTab(page, 'Roadmap');
    await askToChange();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('status').filter({ hasText: 'Il cambio non è stato confermato.' })).toBeVisible();
    await client.activateSession(projectId, await delayed.promise);
    await expect(page.getByText('Ora stai studiando «Subquery».').first()).toBeVisible();
    await expect(page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('status').filter({ hasText: 'Il cambio non è stato confermato.' })).toHaveCount(0);
  } finally {
    
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

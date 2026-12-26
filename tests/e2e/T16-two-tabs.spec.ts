import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { openOnlyProject, openTab, reloadConversation } from '../../packages/testing/src/browser';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const prompt = 'Quale join conserva tutte le righe a sinistra?';
const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt,
  options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 60, version: 1, status: 'draft' });

test('two tabs mirror one conversation: streaming, queue, notice with read-only view, resumption separator, stale command', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorBodies: string[] = [];
  const gates = { stream: Promise.withResolvers<void>(), message: Promise.withResolvers<void>() };
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      let name = names[0]!;
      let args: unknown;
      let message = '';
      let hold: Promise<void> | null = null;
      if (names.includes('ask')) {
        tutorBodies.push(body);
        const call = tutorBodies.length;
        name = 'explain';
        // Calls 1 and 2 stop in the middle of their message until the test lets them go.
        const texts = ['Prima parte della spiegazione. Seconda parte.', 'Risposta alla domanda.', 'Benvenuto sulle subquery.', 'Riprendiamo da dove eravamo.'];
        message = texts[Math.min(call, 4) - 1]!;
        args = { conceptId: call === 3 ? 'subquery' : 'joins', intent: 'Spiegare', presentation: { message } };
        if (call <= 2) hold = call === 1 ? gates.stream.promise : gates.message.promise;
      } else if (name === 'propose_roadmap') args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Riconoscere le subquery', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }] };
      else {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        if (name === 'submit_exercise_draft') args = { item: itemFor((JSON.parse(text) as { itemId: string }).itemId) };
        else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else { const draft = (JSON.parse(text) as { draft: object }).draft; args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft }; }
      }
      const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: 't16', object: 'chat.completion.chunk', created: 1, model: 't16', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const json = JSON.stringify(args);
      const split = hold ? json.indexOf(message) + 'Prima parte'.length : json.length;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: json.slice(0, split) } }] }));
      void (hold ?? Promise.resolve()).then(() => {
        response.write(chunk({ tool_calls: [{ index: 0, function: { arguments: json.slice(split) } }] }));
        response.write(chunk({}, 'tool_calls'));
        response.end('data: [DONE]\n\n');
      });
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('t16-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t16-browser-password');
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
    const activeNodes = async () => (await client.getProject(projectId)).focus.sessions.filter((session) => session.status === 'active').map((session) => session.nodeId);
    const first = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const second = await page.context().newPage();
    await reloadConversation(page);
    await openOnlyProject(second);
    await second.getByRole('button', { name: 'Apri conversazione' }).click();
    const chat1 = page.getByRole('region', { name: 'Conversazione di studio' });
    const chat2 = second.getByRole('region', { name: 'Conversazione di studio' });
    const chats = [chat1, chat2];
    const composer = (tab: typeof page) => tab.getByLabel('Messaggio al Tutor');
    const send = (tab: typeof page) => tab.getByRole('button', { name: 'Invia', exact: true });

    // Streaming: the words of a turn still being written appear in both tabs, and the confirmed message replaces them in both.
    await expect.poll(() => tutorBodies.length).toBe(1);
    for (const chat of chats) await expect(chat.getByText('Prima parte', { exact: false })).toBeVisible();
    gates.stream.resolve();
    for (const chat of chats) await expect(chat.getByText('Prima parte della spiegazione. Seconda parte.', { exact: true })).toHaveCount(1);

    // Queue: a message sent while the Tutor works is queued, and the other tab sees it queued.
    await composer(page).fill('Una domanda');
    await send(page).click();
    await expect.poll(() => tutorBodies.length).toBe(2);
    await composer(page).fill('Seconda in coda');
    await send(page).click();
    await expect.poll(async () => ((await client.getProject(projectId)).conversation?.entries ?? []).find((entry) => entry.text === 'Seconda in coda')?.delivery).toBe('queued');
    await expect(chat2.getByText('Seconda in coda')).toBeVisible();
    await expect(chat2.getByText('in coda', { exact: true })).toBeVisible();

    // The second tab starts a new chat on another node: the first one says where the session went and stays on the chat left, read-only.
    await second.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await second.getByRole('button', { name: 'Subquery: disponibile' }).click();
    await second.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId('new-chat-node-subquery').click();
    await expect.poll(activeNodes).toEqual(['subquery']);
    // R13: «Nuova chat» opened the study view of the new node.
    await second.getByRole('dialog', { name: 'Vista della roadmap' }).getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'La sessione è passata a Subquery in un’altra scheda.' })).toBeVisible();
    await expect(composer(page)).toBeDisabled();
    await expect(send(page)).toBeDisabled();
    await expect(chat1.getByText('Una domanda')).toBeVisible();
    await expect(chat1.getByText('Seconda in coda')).toBeVisible();
    await second.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect(chat2.getByText('Benvenuto sulle subquery.', { exact: true })).toBeVisible();

    // The turn still waiting at the provider answers after the change: nothing reaches the old session.
    gates.message.resolve();

    // «Vai alla sessione attiva» leaves the read-only view.
    await page.getByRole('button', { name: 'Vai alla sessione attiva' }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'in un’altra scheda' })).toHaveCount(0);
    await expect(chat1.getByText('Benvenuto sulle subquery.', { exact: true })).toBeVisible();
    await expect(composer(page)).toBeEnabled();

    // Resuming the first chat from «Sessioni» (ONECHAT: on the map «Studia questo nodo» would move the active chat): separator, one short
    // Tutor turn that takes the queued message, and the other tab is told.
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await openTab(page, 'Sessioni');
    await page.getByTestId(`session-resume-node-${first.refs.sessionId}`).click();
    await expect.poll(activeNodes).toEqual(['joins']);
    // Its node on the map opens the study view of the resumed chat, which stays the active one.
    await openTab(page, 'Roadmap');
    await page.getByRole('button', { name: /^Join: / }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId).toBe(first.refs.sessionId);
    await expect(chat1.getByRole('separator')).toContainText(/^Ripresa · in pausa dal /);
    await expect(chat1.getByText('Riprendiamo da dove eravamo.', { exact: true })).toBeVisible();
    await expect(chat1.getByText('in coda', { exact: true })).toHaveCount(0);
    await expect(chat1.getByText('Risposta alla domanda.')).toHaveCount(0);
    expect(((await client.getProject(projectId)).conversation?.entries ?? []).find((entry) => entry.text === 'Seconda in coda')?.delivery).toBe('delivered');
    await expect(second.getByRole('alert').filter({ hasText: 'La sessione è passata a Join in un’altra scheda.' })).toBeVisible();

    // A tab that never heard of the change is refused by activation version: it says so and passes to the active session.
    const third = await page.context().newPage();
    await third.route(/\/events\?/, (route) => route.abort());
    await openOnlyProject(third);
    await third.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect(third.getByText('Riprendiamo da dove eravamo.', { exact: true })).toBeVisible();
    const help = await page.context().newPage();
    await help.route(/\/events\?/, (route) => route.abort());
    await openOnlyProject(help);
    await help.getByRole('button', { name: 'Apri conversazione' }).click();
    await expect(help.getByText('Riprendiamo da dove eravamo.', { exact: true })).toBeVisible();
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'subquery', sessionId: (await client.getProject(projectId)).focus.sessions.find((session) => session.nodeId === 'subquery')!.sessionId });
    await composer(third).fill('Scritto da una scheda vecchia');
    await send(third).click();
    await expect(third.getByText('Questa scheda non era aggiornata.', { exact: false }).first()).toBeVisible();
    await expect(third.getByRole('region', { name: 'Conversazione di studio' }).getByText('Benvenuto sulle subquery.', { exact: true })).toBeVisible();
    expect(((await client.getProject(projectId)).conversation?.entries ?? []).some((entry) => entry.text === 'Scritto da una scheda vecchia')).toBe(false);

    await composer(help).fill('/example join fra tre tabelle');
    await send(help).click();
    await expect(help.getByText('Questa scheda non era aggiornata.', { exact: false }).first()).toBeVisible();
    await expect(help.getByText('Benvenuto sulle subquery.', { exact: true })).toBeVisible();
    await expect(composer(help)).toHaveValue('');
    await expect(help.getByTestId('tutor-command-retry')).toHaveCount(0);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'joins', sessionId: first.refs.sessionId });
    await reloadConversation(help);
    await expect(composer(help)).toHaveValue('join fra tre tabelle');
  } finally {
    
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

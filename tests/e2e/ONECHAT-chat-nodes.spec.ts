import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createDatabase } from '../../packages/db/src/index';
import { openTab, reloadConversation } from '../../packages/testing/src/browser';

// ONECHAT: one study chat crosses two nodes in sections, the sections control reaches each one (pointer and keyboard, desktop and phone),
// the sections survive a reload, and «Nuova chat» (from «Sessioni» and from the map) leaves the chat in pause with the nodes it touched.
test('a study chat crosses two nodes in sections, reachable from the sections control, and «Nuova chat» starts another', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  let tutorTurns = 0;
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      let name = names[0]!;
      let args: unknown;
      if (names.includes('ask')) {
        tutorTurns += 1;
        name = 'explain';
        args = tutorTurns === 1
          ? { conceptId: 'joins', intent: 'Introdurre', presentation: { message: 'Partiamo dalle join: uniscono le righe di due tabelle.' } }
          : { conceptId: 'subquery', intent: 'Introdurre', presentation: { message: `Ora le subquery (${tutorTurns}): una query dentro un’altra.` } };
      } else if (name === 'propose_roadmap') args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }, { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Riconoscere le subquery', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }] };
      else {
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        if (name === 'submit_exercise_draft') {
          const { itemId } = JSON.parse(text) as { itemId: string };
          args = { item: { itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?',
            options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 60, version: 1, status: 'draft' } };
        } else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else { const draft = (JSON.parse(text) as { draft: object }).draft; args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: draft }; }
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'onechat', object: 'chat.completion.chunk', created: 1, model: 'onechat', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"onechat","object":"chat.completion.chunk","created":1,"model":"onechat","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  try {
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider unavailable');
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('onechat-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-onechat-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL in una chat', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'joins' });
    const chatId = activation.refs.sessionId!;
    await reloadConversation(page);
    await expect(page.getByText('Partiamo dalle join: uniscono le righe di due tabelle.')).toBeVisible();
    // One node only: no sections yet.
    await expect(page.getByTestId('tutor-section-heading')).toHaveCount(0);

    // The learner chooses Subquery on the map: the same chat moves there, in a new section the Tutor opens.
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await page.getByRole('button', { name: 'Subquery: disponibile' }).click();
    const screen = page.getByRole('dialog', { name: 'Vista della roadmap' });
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(page.getByText('Ora stai studiando «Subquery».').first()).toBeVisible();
    await expect(screen.getByText('Ora le subquery (2): una query dentro un’altra.')).toBeVisible();
    const focus = (await client.getProject(projectId)).focus;
    expect(focus.sessions.filter((session) => session.kind === 'study').map((session) => ({ sessionId: session.sessionId, status: session.status, nodeId: session.nodeId, nodes: session.nodes })))
      .toEqual([{ sessionId: chatId, status: 'active', nodeId: 'subquery', nodes: ['joins', 'subquery'] }]);
    const headings = screen.getByTestId('tutor-section-heading');
    await expect(headings).toHaveText(['Join', 'Subquery']);

    // Desktop: the control stands beside the log; a section is reached with the pointer and with the keyboard, and takes the focus.
    const sections = screen.getByRole('navigation', { name: 'Nodi della chat' });
    await expect(sections).toBeVisible();
    await expect(screen.getByTestId('tutor-sections-toggle')).toBeHidden();
    await sections.getByRole('button', { name: 'Join' }).click();
    await expect(headings.filter({ hasText: 'Join' })).toBeFocused();
    await sections.getByRole('button', { name: 'Subquery' }).focus();
    await page.keyboard.press('Enter');
    await expect(headings.filter({ hasText: 'Subquery' })).toBeFocused();
    await page.screenshot({ path: test.info().outputPath('onechat-sections-1280.png') });

    const message = 'Quando conviene una sottoquery invece di una join? Mi fai un esempio? '.repeat(5).trim();
    await page.getByLabel('Messaggio al Tutor').fill(message);
    await page.getByTestId('tutor-send').click();
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length).toBe(3);
    await expect(screen.getByText('Ora le subquery (3): una query dentro un’altra.')).toBeVisible();
    const reply = screen.getByText(message, { exact: true });
    for (const width of [1280, 1024, 861, 840, 1600]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(sections).toBeVisible();
      await expect(screen.getByTestId(`study-section-sessioni-${projectId}`)).toBeInViewport({ ratio: 1 });
      await expect.poll(async () => {
        const bubble = (await reply.boundingBox())!;
        return bubble.x + bubble.width - (await sections.boundingBox())!.x;
      }, { message: `Nodi della chat must not cover the message at ${width}px` }).toBeLessThanOrEqual(0);
    }

    // The sections are the chat's: they come back after a reload.
    await reloadConversation(page);
    await expect(page.getByTestId('tutor-section-heading')).toHaveText(['Join', 'Subquery']);
    await expect(page.getByText('Partiamo dalle join: uniscono le righe di due tabelle.')).toBeVisible();

    // Phone: the control opens from the session header; the section reached stays visible below that sticky header.
    await page.setViewportSize({ width: 360, height: 740 });
    const header = page.locator('.roadmap-session-header:visible');
    const toggle = header.getByTestId('tutor-sections-toggle');
    await expect(toggle).toBeVisible();
    for (const width of [320, 390, 360]) {
      await page.setViewportSize({ width, height: 740 });
      await expect(header.getByRole('button', { name: 'Prossimo nodo' })).toBeInViewport({ ratio: 1 });
      await expect(header.getByRole('button', { name: 'Altre azioni della sessione' })).toBeInViewport({ ratio: 1 });
      await expect(header.getByTestId('study-active-node')).toBeInViewport();
    }
    await toggle.click();
    await page.keyboard.press('Escape');
    await expect(toggle).toBeFocused();
    await expect(page.getByRole('navigation', { name: 'Nodi della chat' })).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await page.screenshot({ path: test.info().outputPath('onechat-sections-360.png') });
    await page.getByRole('navigation', { name: 'Nodi della chat' }).getByRole('button', { name: 'Join' }).click();
    const joinHeading = page.getByTestId('tutor-section-heading').filter({ hasText: 'Join' });
    await expect(joinHeading).toBeFocused();
    await expect(page.getByRole('navigation', { name: 'Nodi della chat' })).toBeHidden();
    await expect.poll(async () => (await joinHeading.boundingBox())!.y - ((await header.boundingBox())!.y + (await header.boundingBox())!.height)).toBeGreaterThanOrEqual(0);
    await expect(joinHeading).toBeInViewport();
    await page.setViewportSize({ width: 1280, height: 800 });

    // «Nuova chat» from «Sessioni»: the chat in course pauses with the nodes it touched, a new one starts on Subquery.
    await page.goto(`/#project-${projectId}`);
    await openTab(page, 'Sessioni');
    await page.getByTestId(`new-chat-${projectId}`).click();
    await expect.poll(async () => (await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'study').map((session) => [session.status, session.nodeId]))
      .toEqual(expect.arrayContaining([['suspended', 'subquery'], ['active', 'subquery']]));
    await expect(page.getByRole('region', { name: 'Conversazione di studio' })).toBeVisible();
    await expect(page.getByTestId('tutor-section-heading')).toHaveCount(0);
    await page.goto(`/#project-${projectId}`);
    await openTab(page, 'Sessioni');
    await expect(page.getByTestId(`session-nodes-${chatId}`)).toHaveText('Nodi toccati: «Join» → «Subquery».');
    await page.screenshot({ path: test.info().outputPath('onechat-sessions-1280.png') });

    // «Nuova chat» from the map: a third chat, on Join.
    await openTab(page, 'Roadmap');
    await page.getByRole('button', { name: 'Join: disponibile' }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId('new-chat-node-joins').click();
    await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Join');
    await expect.poll(async () => (await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'study' && session.status === 'active').map((session) => session.nodeId)).toEqual(['joins']);
    expect((await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'study')).toHaveLength(3);

    // «Nuova chat» meets an unanswered exercise: «Non lo so» answers it and still starts a new chat (not a move of the one in course).
    const third = (await client.getProject(projectId)).focus.activeSessionId!;
    const { pool } = createDatabase(process.env.DATABASE_URL);
    try {
      const item = {
        itemId: 't1-choice', knowledgeTarget: 't1', targetRevision: 1, memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice',
        prompt: 'Quale join tiene tutte le righe di sinistra?', options: [{ id: 'right', text: 'LEFT JOIN', correct: true }, { id: 'wrong', text: 'INNER JOIN', correct: false }],
        estimatedDurationSeconds: 20, version: 1, status: 'validated',
      };
      await pool.query(
        `INSERT INTO exercise_administrations (id, account_id, project_id, session_id, item, target_id, target_revision, shown_at)
         SELECT gen_random_uuid(), account_id, id, $1, $2::jsonb, 't1', 1, now() FROM projects WHERE id = $3`,
        [third, JSON.stringify(item), projectId],
      );
    } finally {
      await pool.end();
    }
    await reloadConversation(page);
    await expect(page.getByRole('region', { name: 'Esercizio', exact: true })).toContainText('Quale join tiene tutte le righe di sinistra?');
    await page.getByRole('dialog', { name: 'Vista della roadmap' }).getByRole('button', { name: 'Roadmap', exact: true }).click();
    await page.getByRole('button', { name: /^Subquery: / }).click();
    await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByTestId('new-chat-node-subquery').click();
    await page.getByRole('dialog', { name: 'Hai un esercizio senza risposta' }).getByTestId('leave-exercise-dont-know').click();
    await expect.poll(async () => (await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'study').map((session) => [session.sessionId === third, session.status, session.nodeId]))
      .toEqual(expect.arrayContaining([[true, 'suspended', 'joins'], [false, 'active', 'subquery']]));
    expect((await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'study')).toHaveLength(4);
    expect((await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === third)).not.toHaveProperty('nodes');
  } finally {
    provider.closeAllConnections();
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

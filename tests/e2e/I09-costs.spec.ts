import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openProject, openTab } from '../../packages/testing/src/browser';

const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('the learner reads the consumption per session and role: the amount the provider communicated, the cache tokens apart, the calls without a known cost counted and never zero, the labels of each provenance', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const model = input.model;
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {} as { itemId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.itemId!) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'i09', object: 'chat.completion.chunk', created: 1, model: 'i09', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      // The Tutor communicates its amount and its cache tokens, the Solver only its tokens (a local model: no price); the other roles return no usage.
      const usage = model === 'tutor' ? { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 300 }, cost_usd: 0.0125 } : model === 'solver' ? { prompt_tokens: 200, completion_tokens: 20 } : undefined;
      response.write(`data: ${JSON.stringify({ id: 'i09', object: 'chat.completion.chunk', created: 1, model: 'i09', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], ...(usage ? { usage } : {}) })}\n\n`);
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
    await page.getByLabel('Email').fill('i09-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i09-browser-password');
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
    await expect.poll(async () => { const preparations = (await client.getProject(projectId)).exercisePreparations ?? []; return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending'); }, { timeout: 60_000 }).toBe(true);
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = activation.refs.sessionId!;
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => { const conversation = (await client.getProject(projectId)).conversation; return conversation?.status !== 'responding' && (conversation?.entries.length ?? 0) > 0; }, { timeout: 60_000 }).toBe(true);

    type Group = { calls: number; callsWithoutKnownCost: number; knownTotalUsd: number | null; roles: { role: string; calls: number; byProvenance: Record<string, number> }[] };
    const costsUrl = `${new URL(page.url()).origin}/api/projects/${projectId}/costs`;
    const read = async () => await (await fetch(costsUrl, { headers: { cookie } })).json() as { sessions: (Group & { sessionId: string })[]; outsideSessions: Group };
    // The server fact first: the Tutor call of the session is recorded with the amount the provider communicated.
    await expect.poll(async () => (await read()).sessions.find((entry) => entry.sessionId === sessionId)?.roles.find((role) => role.role === 'tutor')?.byProvenance.provider_reported ?? 0).toBeGreaterThan(0);
    const costs = await read();
    const session = costs.sessions.find((entry) => entry.sessionId === sessionId)!;
    const tutor = session.roles.find((role) => role.role === 'tutor')!;
    expect(session.callsWithoutKnownCost).toBe(0);
    expect(costs.outsideSessions.callsWithoutKnownCost).toBeGreaterThan(0);
    expect(costs.outsideSessions.knownTotalUsd).toBeNull();

    await page.reload();
    await openProject(page, 'SQL browser', 'Progressi');
    await openTab(page, 'Consumi');
    const panel = page.getByTestId(`costs-${projectId}`);
    await expect(panel).toBeVisible();
    await expect(panel).toContainText('Una chiamata senza costo noto è contata a parte, mai come zero.');
    const amount = await page.evaluate((value) => value.toLocaleString('it-IT', { minimumFractionDigits: 2, maximumFractionDigits: 6 }), session.knownTotalUsd!);
    await expect(page.getByTestId(`cost-total-${sessionId}`)).toContainText(`Totale noto: ${amount} USD.`);
    await expect(page.getByTestId(`cost-total-${sessionId}`)).not.toContainText('senza costo noto');
    const tutorLine = page.getByTestId(`cost-role-${sessionId}-tutor`);
    await expect(tutorLine).toContainText(`importo comunicato dal provider: ${tutor.calls}`);
    await expect(tutorLine).toContainText(`input ${(tutor.calls * 700).toLocaleString('it-IT')}`);
    await expect(tutorLine).toContainText(`cache in lettura ${(tutor.calls * 300).toLocaleString('it-IT')}`);
    await expect(tutorLine).toContainText('cache in scrittura non restituiti');
    await expect(tutorLine).toContainText('tutor (pi-ai');
    await expect(tutorLine).toContainText('locale');

    // Outside the sessions the pool, the roadmap and the proposals ran: no amount, so no total, and the count of what the sum leaves out. The Solver returned tokens and no price.
    const outside = page.getByTestId('cost-total-project');
    await expect(outside).toContainText('Totale noto: non noto o non disponibile.');
    await expect(outside).toContainText(`${costs.outsideSessions.callsWithoutKnownCost} chiamate senza costo noto, non conteggiate nella somma.`);
    await expect(outside).not.toContainText(/Totale noto: 0/);
    await expect(page.getByTestId('cost-role-project-solver')).toContainText('non disponibile:');
    await expect(page.getByTestId('cost-role-project-exercise_generator')).toContainText('non noto:');
    await expect(page.getByTestId('cost-role-project-exercise_generator')).toContainText('Token: nessuno restituito dal provider.');
    await expect(panel).not.toContainText(/limite|allarme|tetto|soglia/i);

    // Every label of §Costi on one page: the same read with a mixed fixture (the server is where the real figures come from; this checks what is said of each case).
    // As the route builds them: a role carries the breakdown fields and its models; only a session or the outside group lists roles and calls.
    const breakdown = (calls: number, extra: object) => ({ calls, byProvenance: { provider_reported: 0, catalog_estimate: 0, subscription_equivalent: 0, not_executed: 0, unavailable: 0, unknown: 0 }, knownTotalUsd: null, subscriptionEquivalentUsd: null, callsWithoutKnownCost: 0, tokens: { callsReporting: 0, input: null, output: null, cacheRead: null, cacheWrite: null }, ...extra });
    const group = (calls: number, extra: object) => ({ roles: [], callList: [], ...breakdown(calls, extra) });
    const mixedRole = (role: string, extra: object) => ({ role, models: [{ model: 'gpt-x', piAiVersion: '1.5.2', accessMode: 'subscription', calls: 3 }], ...breakdown(3, extra) });
    const mixed = {
      sessions: [{ sessionId, ...group(5, {
        byProvenance: { provider_reported: 0, catalog_estimate: 1, subscription_equivalent: 2, not_executed: 1, unavailable: 0, unknown: 1 }, knownTotalUsd: 0.5, subscriptionEquivalentUsd: 0.25, callsWithoutKnownCost: 1,
        roles: [mixedRole('reviewer', { byProvenance: { provider_reported: 0, catalog_estimate: 0, subscription_equivalent: 2, not_executed: 0, unavailable: 0, unknown: 1 }, subscriptionEquivalentUsd: 0.25, callsWithoutKnownCost: 1 }),
          mixedRole('solver', { byProvenance: { provider_reported: 0, catalog_estimate: 0, subscription_equivalent: 0, not_executed: 1, unavailable: 0, unknown: 0 }, knownTotalUsd: 0 })],
      }) }],
      outsideSessions: group(0, {}),
    };
    await page.route(costsUrl, (route) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(mixed) }));
    await page.reload();
    await expect(page.getByTestId(`cost-total-${sessionId}`)).toContainText('Totale noto: 0,50 USD. 1 chiamata senza costo noto, escluse dalla somma.');
    await expect(page.getByTestId(`cost-total-${sessionId}`)).toContainText('Equivalente a consumo (abbonamento, stima da catalogo: non è una spesa effettiva): 0,25 USD.');
    await expect(page.getByTestId(`cost-role-${sessionId}-reviewer`)).toContainText('equivalente a consumo: 2');
    await expect(page.getByTestId(`cost-role-${sessionId}-reviewer`)).toContainText('Totale noto: non noto. 1 chiamata senza costo noto, non conteggiate nella somma.');
    await expect(page.getByTestId(`cost-role-${sessionId}-reviewer`)).toContainText('(pi-ai 1.5.2, abbonamento)');
    await expect(page.getByTestId(`cost-role-${sessionId}-solver`)).toContainText('non eseguita: 1');
    await expect(page.getByTestId(`cost-role-${sessionId}-solver`)).toContainText('Totale noto: 0,00 USD (richieste non eseguite).');
    await page.unroute(costsUrl);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

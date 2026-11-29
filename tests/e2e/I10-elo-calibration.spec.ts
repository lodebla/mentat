import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('the tester compares saved Elo predictions with observed pass rates: empty sample declared, one case with its size and state in words, a contest leaves the sample as invalid, nothing once the view is off', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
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
      response.write(`data: ${JSON.stringify({ id: 'i10', object: 'chat.completion.chunk', created: 1, model: 'i10', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"i04","object":"chat.completion.chunk","created":1,"model":"i04","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('i10-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i10-browser-password');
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
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted').length).toBeGreaterThan(0);
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.length).toBe(1);
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;

    // Tester view on: nothing to compare before the answer, and the panel says so in words.
    const self = (await client.listAccounts()).find((account) => account.email === 'i10-browser@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await page.reload();
    await page.getByTestId('tester-view-toggle').click();
    const panel = page.getByTestId(`tester-elo-calibration-${projectId}`);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('tester-elo-calibration-empty')).toContainText('Nessun caso da confrontare');
    // The administration has a saved prediction, and the I04 panel next to it shows it: the message does not deny it.
    await expect(page.getByTestId(`tester-elo-administration-${exerciseId}`)).toBeVisible();
    await expect(page.getByTestId('tester-elo-calibration-empty')).not.toContainText('non ci sono ancora somministrazioni');
    const calibrationReads: string[] = [];
    page.on('request', (request) => { if (request.method() === 'GET' && request.url().endsWith(`/api/projects/${projectId}/tester/elo-calibration`)) calibrationReads.push(request.url()); });

    // One evaluated pass: its saved prediction, the observed frequency, the size and the declared insufficiency.
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['left'] } } });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    const calibration = await client.getTesterEloCalibration(projectId);
    const bucket = calibration.buckets.find((entry) => entry.sampleSize > 0)!;
    const group = page.getByTestId('tester-elo-calibration-group-1-elo-v1');
    await expect(group).toContainText('1 caso misurato');
    const row = page.getByTestId(`tester-elo-calibration-bucket-1-${bucket.range[0]}`);
    await expect(row).toContainText(`${Math.round(bucket.prediction! * 100)}%`);
    await expect(row).toContainText('100%');
    await expect(row).toContainText('campione insufficiente');
    await expect(page.getByTestId('tester-elo-calibration-empty')).toHaveCount(0);
    // The ends of each range are said in words: the lower one is included, the upper one is not, except the last range that reaches 100%.
    const lowest = calibration.buckets.find((entry) => entry.range[0] === 0)!;
    const highest = calibration.buckets.find((entry) => entry.range[1] === 1)!;
    await expect(page.getByTestId(`tester-elo-calibration-bucket-1-${lowest.range[0]}`)).toContainText('da 0% (incluso) a meno di 20%');
    await expect(page.getByTestId(`tester-elo-calibration-bucket-1-${highest.range[0]}`)).toContainText('da 80% (incluso) a 100% (incluso)');

    // An event that cannot change the comparison does not reload it: once the return turn of the evaluation has settled, a conversation turn adds no read of the panel.
    const settled = async () => { const conversation = (await client.getProject(projectId)).conversation; return conversation?.status !== 'responding' ? conversation?.entries.length ?? 0 : -1; };
    await expect.poll(settled, { timeout: 60_000 }).toBeGreaterThanOrEqual(0);
    let quiet = -1;
    await expect.poll(() => { const stable = calibrationReads.length === quiet; quiet = calibrationReads.length; return stable; }, { intervals: [1_500], timeout: 30_000 }).toBe(true);
    const before = calibrationReads.length;
    const entries = await settled();
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Puoi spiegarmelo ancora?' });
    await expect.poll(settled, { timeout: 60_000 }).toBeGreaterThan(entries);
    await page.waitForTimeout(1_500);
    expect(calibrationReads.length).toBe(before);

    // The contest happens while the stream is down and is not announced by a fact: the page recovers by a resynchronisation, which delivers a newer snapshot and
    // restarts the stream from its cursor. The first connection of the reloaded page is cut; the second is held until the contest is made, and answered with a resync.
    // FINAL punto 1: the project's events arrive on the one stream of the tab, `/api/events?…&project=<id>:<cursor>`, whose resync of a
    // project is `project_resync` { projectId, resync }.
    const eventsUrl = new RegExp(`/api/events\\?.*project=${projectId}`);
    let connections = 0;
    const contestMade = Promise.withResolvers<void>();
    await page.route(eventsUrl, async (route) => {
      connections += 1;
      if (connections === 1) { await route.abort(); return; }
      if (connections === 2) {
        await contestMade.promise;
        await route.fulfill({ status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }, body: `event: project_resync\ndata: ${JSON.stringify({ projectId, resync: { v: 1, reason: 'cursor_expired' } })}\n\n` });
        return;
      }
      await route.continue();
    });
    await page.reload();
    const toggle = page.getByTestId('tester-view-toggle');
    if ((await toggle.getAttribute('aria-pressed')) !== 'true') await toggle.click();
    await expect(group).toContainText('1 caso misurato');
    await expect.poll(() => connections, { timeout: 30_000 }).toBeGreaterThanOrEqual(2);

    // A contest takes the evidence out of the sample as invalid, not as a failure.
    const contested = await fetch(`${new URL(page.url()).origin}/api/projects/${projectId}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ commandId: newCommandId(), exerciseId }) });
    expect(contested.status).toBeLessThan(300);
    contestMade.resolve();
    await expect(page.getByTestId('tester-elo-calibration-excluded')).toContainText('prove non valide 1');
    expect(calibrationReads.length).toBeGreaterThan(before);
    await page.unroute(eventsUrl);
    await expect(group).toContainText('0 casi misurati');
    await expect(row).toContainText('nessun caso');

    // View off: nothing of the comparison remains on the page, and the read is refused.
    await page.getByTestId('tester-view-toggle').click();
    await expect(panel).toHaveCount(0);
    expect((await fetch(`${new URL(page.url()).origin}/api/projects/${projectId}/tester/elo-calibration`, { headers: { cookie } })).status).toBe(403);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

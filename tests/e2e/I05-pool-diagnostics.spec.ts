import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from '@playwright/test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('the tester reads the pool: thresholds declared not calibrated, an item with its sample and its rate, a manual retirement that leaves its evidence, and the panel reloads for it', async ({ page }) => {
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
      response.write(`data: ${JSON.stringify({ id: 'i05', object: 'chat.completion.chunk', created: 1, model: 'i05', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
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
    await page.getByLabel('Email').fill('i05-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('an-i05-browser-password');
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
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted').length).toBeGreaterThan(0);
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.length).toBe(1);
    const exerciseId = (await client.getProject(projectId)).exercises![0]!.exerciseId;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['left'] } } });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');

    const self = (await client.listAccounts()).find((account) => account.email === 'i05-browser@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await page.reload();
    await page.getByTestId('tester-view-toggle').click();
    const panel = page.getByTestId(`tester-pool-diagnostics-${projectId}`);
    await expect(panel).toBeVisible();
    await expect(page.getByTestId('pool-thresholds')).toContainText('non calibrate');
    await expect(page.getByTestId('pool-thresholds')).toContainText('almeno 3 evidenze');
    await expect(page.getByTestId('pool-thresholds')).toContainText('50 punti percentuali');
    await expect(page.getByTestId('pool-thresholds')).toContainText('almeno 2 aperture su richiesta');
    await expect(page.getByTestId('pool-thresholds')).toContainText('Una segnalazione non ritira l’esercizio');

    // The item that was answered: one evidence, a pass, and the reading says it is not compared with so few.
    const read = await client.getTesterPoolDiagnostics(projectId);
    const answered = read.items.find((item) => item.activeEvidenceIds.length === 1)!;
    const row = page.getByTestId(`pool-active-${answered.itemId}`);
    await expect(row).toBeVisible();
    await expect(page.getByTestId(`pool-evidences-${answered.itemId}`)).toHaveText('1');
    await expect(page.getByTestId(`pool-rate-${answered.itemId}`)).toHaveText('100%');
    await expect(page.getByTestId(`pool-reading-${answered.itemId}`)).toContainText('non confrontato: 1 evidenza su almeno 3');
    await expect(row).toHaveAttribute('data-flagged', 'false');
    await expect(page.getByTestId(`pool-clarifications-${answered.itemId}`)).toHaveText('nessuno');

    // Retiring from the tester pool (E14) with a note: the panel reloads on the event and says what remains, without any evidence removed.
    const reads: string[] = [];
    page.on('request', (request) => { if (request.method() === 'GET' && request.url().endsWith(`/api/projects/${projectId}/tester/pool-diagnostics`)) reads.push(request.url()); });
    await page.getByTestId(`tester-note-${answered.itemId}`).fill('Distrattori troppo deboli');
    await page.getByTestId(`tester-retire-${answered.itemId}`).click();
    const retired = page.getByTestId(`pool-retired-${answered.itemId}`);
    await expect(retired).toContainText('ritiro a mano');
    await expect(retired).toContainText('Distrattori troppo deboli');
    await expect(retired).toContainText('1 evidenza attiva resta');
    expect(reads.length).toBeGreaterThan(0);
    await expect(page.getByTestId(`pool-active-${answered.itemId}`)).toHaveCount(0);
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');

    // View off: nothing of the diagnostics remains on the page, and the read is refused.
    await page.getByTestId('tester-view-toggle').click();
    await expect(panel).toHaveCount(0);
    expect((await fetch(`${new URL(page.url()).origin}/api/projects/${projectId}/tester/pool-diagnostics`, { headers: { cookie } })).status).toBe(403);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

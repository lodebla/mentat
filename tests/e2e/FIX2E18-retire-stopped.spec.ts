// FIX2E18 browser flow (review FIXE18, P3): a manual retirement on a key under review (E18) queues no replacement, and the tester pool
// says so instead of announcing a replacement in preparation; on a key that is not under review it still announces it. Setup derived
// from the E14/E16 flows.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';

test('the tester pool announces a replacement only when the retirement queued one', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const names = input.tools.map((tool) => tool.function.name);
      const name = names.includes('ask') ? 'ask' : names[0]!;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const request_ = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; targetRevision?: string; draft?: object } : {};
      const item = { itemId: request_.itemId, knowledgeTarget: 't1', targetRevision: request_.targetRevision, memoryMeasurement: 'none', difficultyBand: 'intermediate', level: request_.level, type: 'multiple_choice', prompt: 'Quale join conserva tutte le righe a sinistra?', options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere le join', requiredLevel: 2 }], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
        : name === 'ask' ? { conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Parliamo delle join.' }, response: { kind: 'free_text' } }
        : name === 'submit_exercise_draft' ? { item }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: request_.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'fix2e18', object: 'chat.completion.chunk', created: 1, model: 'fix2e18', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"fix2e18","object":"chat.completion.chunk","created":1,"model":"fix2e18","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Provider unavailable');
  try {
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(process.env.MENTAT_E2E_BOOTSTRAP_TOKEN!);
    await page.getByLabel('Email').fill('fix2e18-tester@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-fix2e18-browser-password');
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
    const self = (await client.listAccounts()).find((account) => account.email === 'fix2e18-tester@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL chiave ferma', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const settled = async () => ((await client.getProject(projectId)).exercisePreparations ?? []).every((entry) => entry.status !== 'pending');
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).length >= 2 && await settled(), { timeout: 30_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    /** The active items of the key t1 · revision 1 · level 1. */
    const active = async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.targetId === 't1' && entry.level === 1 && entry.status === 'admitted' && !entry.retirement);
    const replacementOf = async (itemId: string) => ((await client.getProject(projectId)).exercisePreparations ?? []).find((entry) => entry.replacesItemId === itemId);

    await page.reload();
    const pooled = page.getByTestId(`tester-pool-${projectId}`);
    const status = pooled.getByTestId('tester-pool-status');
    // A key that is not under review: the retirement queues a replacement and the confirmation says so.
    const ordinary = (await active())[0]!.itemId!;
    await page.getByLabel(`Nota del ritiro per ${ordinary}`).fill('Distrattore ambiguo');
    await page.getByTestId(`tester-retire-${ordinary}`).click();
    await expect(status).toHaveText('Esercizio ritirato: la sostituzione è in preparazione.');
    await expect.poll(async () => (await replacementOf(ordinary))?.status, { timeout: 30_000 }).toBe('admitted');

    // Two consecutive contestations in one lineage put the key under review.
    // With `onlyPass`, the learner answers correctly only that item: only a valid pass would move the study ladder to level 2.
    const answered = async (onlyPass?: string): Promise<{ exerciseId: string; itemId: string }> => {
      const before = new Set(((await client.getProject(projectId)).exercises ?? []).map((exercise) => exercise.exerciseId));
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
      await expect.poll(async () => ((await client.getProject(projectId)).exercises ?? []).some((exercise) => !before.has(exercise.exerciseId))).toBe(true);
      const exerciseId = (await client.getProject(projectId)).exercises!.find((exercise) => !before.has(exercise.exerciseId))!.exerciseId;
      const itemId = (await client.getExercise(projectId, exerciseId)).item!.itemId;
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: [onlyPass === undefined || itemId === onlyPass ? 'left' : 'inner'] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      // «effortful» keeps the band: the selection asks no band refill the provider (always intermediate) could not make.
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
      // The outcome starts a Tutor comment that blocks the next exercise until the turn finishes.
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
      return { exerciseId, itemId };
    };
    const contested = await answered();
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: contested.exerciseId });
    await expect.poll(async () => (await replacementOf(contested.itemId))?.status, { timeout: 30_000 }).toBe('admitted');
    const lineage = (await replacementOf(contested.itemId))!.itemId!;
    // The pool decides which ready item is administered: the others are answered wrongly on the way to the replacement, so the level stays 1.
    let next = await answered(lineage);
    for (let attempt = 0; next.itemId !== lineage && attempt < 4; attempt += 1) next = await answered(lineage);
    expect(next.itemId).toBe(lineage);
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: next.exerciseId });
    await expect.poll(async () => (await client.getProject(projectId)).targetReviews?.length).toBe(1);
    await expect.poll(settled).toBe(true);

    // The key is under review and another item is still active on it: its retirement queues nothing and the confirmation says so.
    const remaining = (await active())[0]!.itemId!;
    const known = ((await client.getProject(projectId)).exercisePreparations ?? []).map(({ workId }) => workId).sort();
    await page.reload();
    await expect(pooled.getByTestId('target-review-t1-1')).toBeVisible();
    await page.getByLabel(`Nota del ritiro per ${remaining}`).fill('Fuori dal pool');
    await page.getByTestId(`tester-retire-${remaining}`).click();
    await expect(status).toHaveText('Esercizio ritirato: nessuna sostituzione in preparazione.');
    const after = await client.getProject(projectId);
    expect(after.exercisePreparations!.find((entry) => entry.itemId === remaining)!.retirement).toMatchObject({ reason: 'manual', note: 'Fuori dal pool' });
    expect(after.exercisePreparations!.map(({ workId }) => workId).sort()).toEqual(known);
  } finally { const closed = once(provider, 'close'); provider.close(); await closed; }
});

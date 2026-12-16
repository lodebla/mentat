import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// V03: the review of today in the browser. The plan proposes the due recall targets of the project; «Inizia il ripasso» opens one review
// session that a second tab follows; the header shows only «Ripasso · N di M · circa X min», the reduced map marks the current concept,
// «Prossimo ripasso» follows the plan, «Ripasso di oggi fatto» names the verified targets in words, and «Riprendi la sessione su Join»
// gives the study session back. The browser environment runs on a fixed clock: the fixture makes the recalls due by moving their
// schedule back, as I07 moves answers back. Answers go through the API; every DOM check waits for the confirmed fact first.
let generated = 0;
const itemFor = (targetId: string, itemId: string) => ({ itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('starts today’s review from the plan, follows it to «Ripasso di oggi fatto» in two tabs and gives the study session back', async ({ page, context }) => {
  const performanceId = crypto.randomUUID();
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; draft?: object } : {} as { targetId?: string; draft?: object };
      const args = name === 'propose_roadmap' ? { version: '1', concepts: [
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
      ], targets: [
        { id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
        { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Leggere una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1', `v03-e2e-${++generated}`) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'v03', object: 'chat.completion.chunk', created: 1, model: 'v03', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"v03","object":"chat.completion.chunk","created":1,"model":"v03","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('v03-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v03-browser-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
    const configured = await page.evaluate(async (endpoint) => {
      const credential = await fetch('/api/admin/credentials', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'provider_endpoint', provider: 'openai-compatible', value: endpoint }) });
      const { credentialId } = await credential.json() as { credentialId: string };
      const statuses: number[] = [];
      for (const role of ['roadmap_generator', 'exercise_generator', 'solver']) {
        const result = await fetch('/api/models/configurations', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: role, endpointCredentialId: credentialId, apiKeyCredentialId: null, parameters: {} }) });
        statuses.push(result.status);
      }
      const disclosures = await (await fetch('/api/account/provider-disclosures')).json() as { role: string; disclosureId: string }[];
      for (const disclosure of disclosures) await fetch('/api/account/provider-disclosures', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ role: disclosure.role, disclosureId: disclosure.disclosureId }) });
      return statuses;
    }, `http://127.0.0.1:${address.port}/v1`);
    expect(configured).toEqual([201, 201, 201]);
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL ripasso', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Two ready recall items per target: one for the study check, one for the review.
    for (const targetId of ['t1', 't1', 't2', 't2']) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return ['t1', 't2'].every((targetId) => preparations.filter((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted').length >= 2);
    }).toBe(true);

    const studySessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    /** Close each answer only once the server asks for the difficulty. */
    const answer = async (exerciseId: string, value = 'LEFT JOIN') => {
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    };
    // The study exercise is one level above the highest pass: a level-1 pass on each target, before the server's fixed clock
    // (2026-01-02T03:04:05Z), brings its recall item.
    for (const targetId of ['t1', 't2']) {
      await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date('2026-01-02T03:00:00.000Z') });
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      await expect.poll(async () => (await client.getProject(projectId)).exercises?.find((exercise) => exercise.targetId === targetId && exercise.phase === 'awaiting_answer')?.exerciseId).toBeTruthy();
      await answer((await client.getProject(projectId)).exercises!.find((exercise) => exercise.targetId === targetId && exercise.phase === 'awaiting_answer')!.exerciseId);
    }
    // The recalls fall due: each schedule moves back by one interval, so the due date is the moment of the recall.
    const { pool } = createDatabase(process.env.DATABASE_URL);
    try {
      const moved = await pool.query(
        `UPDATE target_memory_states
         SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
           to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE project_id = $1 AND memory->>'status' = 'scheduled'`, [projectId]);
      expect(moved.rowCount).toBe(2);
    } finally {
      await pool.end();
    }
    const plan = await client.getReviewPlan();
    expect(plan.projects.map(({ projectId: id, items }) => [id, items.map(({ targetId }) => targetId)])).toEqual([[projectId, ['t1', 't2']]]);

    await openOnlyProject(page);
    await openTab(page, 'Ripasso');
    const other = await context.newPage();
    await openOnlyProject(other);
    await openTab(other, 'Ripasso');
    const review = page.getByRole('region', { name: 'Ripasso di SQL ripasso' });
    const otherReview = other.getByRole('region', { name: 'Ripasso di SQL ripasso' });
    await review.getByRole('button', { name: 'Inizia il ripasso · circa 2 min' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('started');
    const started = (await client.getProject(projectId)).review!;
    await expect(review.getByRole('heading', { name: 'Ripasso · 1 di 2 · circa 2 min', exact: true })).toBeVisible();
    await expect(review.getByRole('list', { name: 'Mappa ridotta del ripasso' }).locator('[aria-current="step"]')).toHaveText('Join (nodo in ripasso)');
    // The review's own announcement (the exercise panel inside has its own status lines).
    await expect(review.getByTestId(`review-status-${projectId}`)).toHaveText('Ripasso 1 di 2.');
    // The second tab follows the same session through the project's facts.
    await expect(otherReview.getByRole('heading', { name: 'Ripasso · 1 di 2 · circa 2 min', exact: true })).toBeVisible();
    expect((await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'review')).toHaveLength(1);

    // «Prossimo ripasso» waits for the answer; then it moves to the next planned target, on its concept.
    await expect(review.getByRole('button', { name: 'Prossimo ripasso' })).toBeDisabled();
    await answer(started.currentExerciseId!);
    await expect.poll(async () => (await client.getProject(projectId)).review?.items[0]?.state).toBe('verified');
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.position).toBe(2);
    await expect(review.getByRole('heading', { name: 'Ripasso · 2 di 2 · circa 1 min', exact: true })).toBeVisible();
    await expect(review.getByRole('list', { name: 'Mappa ridotta del ripasso' }).locator('[aria-current="step"]')).toHaveText('Sottoquery (nodo in ripasso)');
    await expect(otherReview.getByRole('heading', { name: 'Ripasso · 2 di 2 · circa 1 min', exact: true })).toBeVisible();

    await answer((await client.getProject(projectId)).review!.currentExerciseId!, 'RIGHT JOIN');
    await expect.poll(async () => (await client.getProject(projectId)).review?.items[1]?.state).toBe('verified');
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
    const done = review.getByRole('region', { name: 'Ripasso di oggi fatto' });
    await expect(done.getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveText(['Riconoscere una LEFT JOIN']);
    await expect(done.getByRole('list', { name: 'Da riprendere' }).getByRole('listitem')).toHaveText(['Leggere una sottoquery']);
    await expect(done).not.toContainText(/%|punt|\d/);
    await expect(review.getByTestId(`review-status-${projectId}`)).toHaveText('Ripasso di oggi fatto.');

    // A reload keeps the same review and its states.
    await page.reload();
    await expect(done.getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveText(['Riconoscere una LEFT JOIN']);
    await expect(done.getByRole('list', { name: 'Da riprendere' }).getByRole('listitem')).toHaveText(['Leggere una sottoquery']);

    await review.getByRole('button', { name: 'Riprendi la sessione su Join' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId).toBe(studySessionId);
    expect((await client.getProject(projectId)).review).toMatchObject({ reviewId: started.reviewId, status: 'completed' });
    await expect(page.getByRole('region', { name: 'Ripasso di SQL ripasso' })).toHaveText(/Ripasso di oggi fatto\./);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

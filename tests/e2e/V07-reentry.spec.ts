import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// V07: after a significant pause «Oggi» shows an ordinary review card: no label of its own, no word on the absence, the missed reviews or
// the days gone, only the reason of the order («Partendo da ciò che serve per Join.»). A reload is the same return, never a second one.
// The web server runs on the real clock: the pause is made by moving the learner's last study activity back three days, and the recalls
// fall due by moving their schedule back (as V04). Every check of the page waits for the confirmed plan first.
let generated = 0;
const itemFor = (targetId: string, itemId: string) => ({ itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('after a pause «Oggi» offers an ordinary review that starts from what Join needs, once, with nothing about the absence', async ({ page }) => {
  // Roadmap, four preparations and two evaluated recalls go through the real worker before the page is checked.
  test.setTimeout(180_000);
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
        { id: 'basics', title: 'Basi', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
      ], targets: [
        { id: 'z1', conceptId: 'basics', revision: '1', statement: 'Leggere una tabella', requiredLevel: 2 },
        { id: 'j1', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['basics', 'joins'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 'z1', `v07-e2e-${++generated}`) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'v07', object: 'chat.completion.chunk', created: 1, model: 'v07', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"v07","object":"chat.completion.chunk","created":1,"model":"v07","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('v07-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v07-browser-password');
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
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Two ready recall items per target: one for the study check, one for the review.
    for (const targetId of ['z1', 'z1', 'j1', 'j1']) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return ['z1', 'j1'].every((targetId) => preparations.filter((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted').length >= 2);
    }, { timeout: 90_000 }).toBe(true);

    // The last effective study is on Join: z1 first, then j1, in a study session on the open node (Join waits for its prerequisite).
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basics' });
    for (const targetId of ['z1', 'j1']) {
      // The study exercise is one level above the highest pass: a level-1 pass, before the server's fixed clock (2026-01-02T03:04:05Z),
      // brings the recall item.
      await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date('2026-01-02T03:00:00.000Z') });
      const administered = await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      const exerciseId = administered.refs.exerciseId!;
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    }
    expect((await client.getReviewPlan()).reentry).toBeNull();
    // Three days away: the recalls fall due and the last study activity is more than 48 hours old.
    const { pool } = createDatabase(process.env.DATABASE_URL);
    try {
      const moved = await pool.query(
        `UPDATE target_memory_states
         SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
           to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE project_id = $1 AND memory->>'status' = 'scheduled'`, [projectId]);
      expect(moved.rowCount).toBe(2);
      const away = await pool.query(
        `UPDATE project_events
         SET occurred_at = occurred_at - interval '3 days',
             data = jsonb_set(data, '{occurredAt}', to_jsonb(to_char((occurred_at - interval '3 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE project_id = $1 AND event_type = 'study_activity_recorded'`, [projectId]);
      expect(away.rowCount).toBeGreaterThanOrEqual(2);
    } finally {
      await pool.end();
    }
    expect((await client.getStudyActivity()).pause.state).toBe('significant_pause');

    // The first access after the pause: the server has the return and its plan before the page is checked.
    const plan = await client.getReviewPlan();
    expect(plan.reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'joins', orderReason: 'Partendo da ciò che serve per Join.' });
    expect(plan.projects.map(({ projectId: id, items }) => [id, items.map(({ targetId }) => targetId)])).toEqual([[projectId, ['z1', 'j1']]]);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const today = page.getByRole('region', { name: 'Oggi', exact: true });
    const group = today.getByRole('list', { name: 'Piano di oggi per progetto' }).getByRole('listitem');
    await expect(group).toHaveCount(1);
    await expect(group).toContainText('Ripasso · SQL ripasso · 2 nodi · ~2 min');
    await expect(group).toContainText('2 ripassi');
    await expect(group.getByText('Partendo da ciò che serve per Join.', { exact: true })).toBeVisible();
    // An ordinary card: no label of its own, nothing about the absence, the missed reviews or the days gone.
    await expect(today).not.toContainText(/rientr|assenz|giorni|pers[ei]|arretrat|debito/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // A reload is the same return and the same version.
    await page.reload();
    await expect(group.getByText('Partendo da ciò che serve per Join.', { exact: true })).toBeVisible();
    const again = await client.getReviewPlan();
    expect(again.version).toBe(plan.version);
    expect(again.reentry?.eventId).toBe(plan.reentry!.eventId);

    // «Inizia» by keyboard opens the review on the prerequisite first.
    const begin = today.getByRole('button', { name: 'Inizia il ripasso di SQL ripasso' });
    await begin.focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('started');
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.find((exercise) => exercise.phase === 'awaiting_answer')?.targetId).toBe('z1');
    const review = page.getByRole('region', { name: 'Ripasso di SQL ripasso' });
    await expect(review.getByRole('heading', { name: 'Ripasso · 1 di 2 · circa 2 min', exact: true })).toBeVisible();
    await expect(review).not.toContainText(/rientr|assenz|giorni|pers[ei]/i);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter(({ type }) => type === 'review_reentry_recorded')).toHaveLength(1);
  } finally {
    provider.close();
  }
});

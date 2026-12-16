import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// V04: «Oggi» manages the plan of the day. It groups the plan by project with the number of reviews, the estimate and «Inizia»; both
// «Inizia» (here and in the project) lead to the same session, which a second tab follows; «Sessione lampo» takes one or two reviews
// from the head of the queue and «Ripassa ancora» never starts by itself: with nothing left it says so in words and creates nothing.
// The fixture and the clock are those of V03: the recalls are made due by moving their schedule back; the answers go through the API,
// and every check of the page waits for the confirmed fact first.
let generated = 0;
const itemFor = (targetId: string, itemId: string) => ({ itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: targetId === 't1' ? 45 : 60, version: 1, status: 'draft' });

test('manages the plan from «Oggi»: starts the review, follows it in two tabs, offers the quick session and never reviews more by itself', async ({ page, context }) => {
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
        { id: 't3', conceptId: 'subqueries', revision: '1', statement: 'Annidare una sottoquery', requiredLevel: 2 },
      ], performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1', `v04-e2e-${++generated}`) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'v04', object: 'chat.completion.chunk', created: 1, model: 'v04', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"v04","object":"chat.completion.chunk","created":1,"model":"v04","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('v04-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v04-browser-password');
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
    for (const targetId of ['t1', 't1', 't2', 't2', 't3', 't3']) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return ['t1', 't2', 't3'].every((targetId) => preparations.filter((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted').length >= 2);
    }).toBe(true);

    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    /** Answers the exercise right and closes it, waiting for each confirmed phase. */
    const answer = async (exerciseId: string) => {
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    };
    for (const targetId of ['t1', 't2', 't3']) {
      // The study exercise is one level above the highest pass: a level-1 pass, before the server's fixed clock (2026-01-02T03:04:05Z),
      // brings the recall item.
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
      expect(moved.rowCount).toBe(3);
    } finally {
      await pool.end();
    }
    // Today's plan keeps to the budget of one minute: only the first due target is proposed, the others stay in the queue.
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    const plan = await client.getReviewPlan();
    expect(plan.projects.map(({ projectId: id, items }) => [id, items.map(({ targetId }) => targetId)])).toEqual([[projectId, ['t1']]]);
    expect(plan.quickReviewAvailable).toBe(true);

    await page.setViewportSize({ width: 390, height: 844 });
    // Three tabs: this one starts on «Oggi» and goes to the project with the session; `other` is on the project's «Ripasso»; `home` stays on «Oggi».
    await page.reload();
    const other = await context.newPage();
    await openOnlyProject(other);
    await openTab(other, 'Ripasso');
    const home = await context.newPage();
    await home.goto('/');
    const today = page.getByRole('region', { name: 'Oggi', exact: true });
    const otherToday = home.getByRole('region', { name: 'Oggi', exact: true });
    await expect(today.getByRole('heading', { name: 'Oggi', exact: true })).toBeVisible();
    const group = today.getByRole('list', { name: 'Piano di oggi per progetto' }).getByRole('listitem');
    await expect(group).toHaveCount(1);
    await expect(group).toContainText('Ripasso · SQL ripasso · 1 nodo · ~1 min');
    await expect(group).toContainText('1 ripasso');
    await expect(today).not.toContainText(/arretrat|debito|punteggio|streak|serie/i);
    // No horizontal scrolling at 390 × 844.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

    // «Inizia» by keyboard: focus, Enter. The session opens in the project (its page takes the place of «Oggi») and the focus goes there.
    const begin = today.getByRole('button', { name: 'Inizia il ripasso di SQL ripasso' });
    await expect(begin).toHaveText('Inizia');
    await begin.focus();
    await page.keyboard.press('Enter');
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('started');
    const review = page.getByRole('region', { name: 'Ripasso di SQL ripasso' });
    const otherReview = other.getByRole('region', { name: 'Ripasso di SQL ripasso' });
    // The focus goes to the session in the project: on its section, or on what the exercise inside it takes first.
    await expect.poll(() => page.evaluate((id) => document.getElementById(`review-${id}`)?.contains(document.activeElement) ?? false, projectId)).toBe(true);
    await expect(review.getByRole('heading', { name: 'Ripasso · 1 di 1 · circa 1 min', exact: true })).toBeVisible();
    // The second tab follows the same session; «Oggi» in the third offers to resume it instead of a second start.
    await expect(otherReview.getByRole('heading', { name: 'Ripasso · 1 di 1 · circa 1 min', exact: true })).toBeVisible();
    await expect(otherToday.getByRole('button', { name: 'Riprendi il ripasso di SQL ripasso', exact: true })).toHaveText('Riprendi');
    expect((await client.getProject(projectId)).focus.sessions.filter((session) => session.kind === 'review')).toHaveLength(1);
    await expect(otherToday.getByRole('list', { name: 'Sessioni aperte o in pausa' })).toContainText('SQL ripasso — ripasso attivo');

    const started = (await client.getProject(projectId)).review!;
    await expect(review.getByRole('button', { name: 'Prossimo ripasso' })).toBeDisabled();
    await answer(started.currentExerciseId!);
    await expect.poll(async () => (await client.getProject(projectId)).review?.items[0]?.state).toBe('verified');
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
    const done = review.getByRole('region', { name: 'Ripasso di oggi fatto' });
    await expect(done.getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveText(['Riconoscere una LEFT JOIN']);
    await expect(review.getByTestId(`review-status-${projectId}`)).toHaveText('Ripasso di oggi fatto.');
    await expect(otherToday.getByRole('list', { name: 'Piano di oggi per progetto' })).toContainText('SQL ripasso — ripasso di oggi fatto');
    // The plan within the budget is done: nothing else started by itself.
    expect((await client.getReviewPlan()).sessions.map(({ mode, status }) => [mode, status])).toEqual([['ordinary', 'completed']]);

    // The quick session: the two reviews at the head of the queue, within two minutes, started from «Oggi» in the third tab.
    await otherToday.getByRole('button', { name: 'Sessione lampo · 2 min' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.mode).toBe('quick');
    await expect(review.getByRole('heading', { name: 'Sessione lampo · 1 di 2 · circa 2 min', exact: true })).toBeVisible();
    const quick = (await client.getReviewPlan()).sessions.find(({ mode }) => mode === 'quick')!;
    expect(quick).toMatchObject({ status: 'active', budgetSeconds: 120, estimatedDurationSeconds: 120, budgetExceeded: false, targetIds: ['t2', 't3'] });
    await answer((await client.getProject(projectId)).review!.currentExerciseId!);
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.position).toBe(2);
    await answer((await client.getProject(projectId)).review!.currentExerciseId!);
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.status).toBe('completed');
    await expect(review.getByRole('region', { name: 'Ripasso di oggi fatto' }).getByRole('list', { name: 'Verificati' }).getByRole('listitem')).toHaveCount(2);

    // «Ripassa ancora» only on an explicit click, and with nothing left it says so in words and creates nothing.
    const exercisesBefore = (await client.getProject(projectId)).exercises?.length ?? 0;
    const more = review.getByRole('button', { name: 'Ripassa ancora' });
    await expect(more).toHaveAccessibleDescription(/supera il tempo per il ripasso di oggi/);
    // The summary can show while «Prossimo ripasso» is still settling (the panel is busy and its buttons disabled): focus() does not wait.
    await expect(more).toBeEnabled();
    await more.focus();
    await page.keyboard.press('Enter');
    await expect(review.getByTestId(`review-status-${projectId}`)).toHaveText(/non c’è altro da ripassare ora/);
    expect((await client.getReviewPlan()).sessions.filter(({ mode }) => mode === 'voluntary')).toEqual([]);
    expect((await client.getProject(projectId)).exercises?.length ?? 0).toBe(exercisesBefore);
    // The empty queue is said in words in «Oggi»; the quick session stays available and explains itself.
    await home.goto('/');
    await otherToday.getByRole('button', { name: 'Sessione lampo · 2 min' }).click();
    await expect(otherToday.getByTestId('today-status')).toHaveText(/nessun ripasso da fare ora/);
    expect((await client.getProject(projectId)).exercises?.length ?? 0).toBe(exercisesBefore);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

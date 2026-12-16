import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// V05: «Spiegami di nuovo questo» inside a review. After two non-pass outcomes on the planned target and level the offer stands before
// the third trial, never beside an open one; choosing it reuses the conversation (the Tutor explains, nothing is graded); «Prossimo
// ripasso» ignores it and presents the planned trial. The browser environment runs on a fixed clock: the fixture makes the recall due by
// moving its schedule back, as V03 does. Every DOM check waits for the confirmed server state first.
const MESSAGE = 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.';
let generated = 0;
const itemFor = (itemId: string) => ({ itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('offers «Spiegami di nuovo questo» before the third review trial, never beside an open one; choosing it explains, «Prossimo ripasso» ignores it', async ({ page }) => {
  const performanceId = crypto.randomUUID();
  const tutorCalls: string[] = [];
  const provider = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { draft?: object } : {} as { draft?: object };
      let args: unknown;
      if (input.model === 'tutor') {
        name = 'explain';
        tutorCalls.push(name);
        args = { conceptId: 'joins', intent: 'Spiegare di nuovo il target senza valutare', presentation: { message: MESSAGE } };
      } else if (name === 'propose_roadmap') {
        args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
      } else if (name === 'submit_exercise_draft') args = { item: itemFor(`v05-e2e-${++generated}`) };
      else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 'v05', object: 'chat.completion.chunk', created: 1, model: 'v05', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"v05","object":"chat.completion.chunk","created":1,"model":"v05","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('v05-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-v05-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL aiuto', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Four ready recall items: a pass, two failures, and the review's third trial.
    for (let index = 0; index < 4; index++) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.targetId === 't1' && entry.level === 2 && entry.status === 'admitted').length).toBeGreaterThanOrEqual(4);

    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const answer = async (exerciseId: string, value: string) => {
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    };
    // The study exercise is one level above the highest pass: a level-1 pass, before the server's fixed clock (2026-01-02T03:04:05Z),
    // brings the recall items.
    await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId: 't1', at: new Date('2026-01-02T03:00:00.000Z') });
    for (const [index, value] of ['LEFT JOIN', 'INNER JOIN', 'RIGHT JOIN'].entries()) {
      const { refs } = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
      await expect.poll(async () => (await client.getExercise(projectId, refs.exerciseId!)).phase).toBe('awaiting_answer');
      await answer(refs.exerciseId!, value);
      // D6 (TAUGHT): the Tutor comments each outcome of the study chat before the next exercise.
      await expect.poll(async () => { const conversation = (await client.getProject(projectId)).conversation; return conversation?.status === 'idle' ? conversation.entries.filter((entry) => entry.author === 'tutor').length : -1; }).toBe(index + 1);
    }
    expect(tutorCalls).toEqual(['explain', 'explain', 'explain']);
    tutorCalls.length = 0;
    const { pool } = createDatabase(process.env.DATABASE_URL);
    try {
      const moved = await pool.query(
        `UPDATE target_memory_states
         SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
           to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
         WHERE project_id = $1 AND memory->>'status' = 'scheduled'`, [projectId]);
      expect(moved.rowCount).toBe(1);
    } finally {
      await pool.end();
    }
    expect((await client.getReviewPlan()).projects.map(({ items }) => items.map(({ targetId }) => targetId))).toEqual([['t1']]);
    const evaluated = async () => ((await client.getProject(projectId)).exercises ?? []).filter((exercise) => exercise.phase === 'evaluated').length;
    // The seeded level-1 pass and the three recall answers.
    expect(await evaluated()).toBe(4);

    await openOnlyProject(page);
    await openTab(page, 'Ripasso');
    const review = page.getByRole('region', { name: 'Ripasso di SQL aiuto' });
    const offer = review.getByRole('button', { name: 'Spiegami di nuovo questo' });
    await review.getByRole('button', { name: 'Inizia il ripasso · circa 1 min' }).click();
    // The review stands before its third trial with the offer: no trial is open.
    await expect.poll(async () => (await client.getProject(projectId)).review?.explainAgain?.targetId ?? null).toBe('t1');
    const offered = (await client.getProject(projectId)).review!;
    expect(offered).toMatchObject({ status: 'started', position: 0, currentExerciseId: null, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 't1', level: 2 } });
    await expect(offer).toBeVisible();
    await expect(review.getByTestId('exercise-panel')).toHaveCount(0);

    // Choosing it: the Tutor explains in the review's conversation; nothing is administered, graded, skipped or completed.
    await offer.click();
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.sessionId === offered.sessionId && entry.author === 'tutor' && entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
    await expect(review.getByRole('list', { name: 'Conversazione del ripasso' }).getByText(MESSAGE)).toBeVisible();
    const explained = await client.getProject(projectId);
    expect(explained.conversation?.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
    expect(explained.review).toMatchObject({ reviewId: offered.reviewId, status: 'started', position: 0, currentExerciseId: null, explainAgain: { targetId: 't1' } });
    expect(await evaluated()).toBe(4);
    // The review called the Tutor once, for the explanation.
    expect(tutorCalls).toEqual(['explain']);

    // Ignoring it: «Prossimo ripasso» presents the planned trial as is; beside the open trial there is neither the offer nor the conversation.
    await review.getByRole('button', { name: 'Prossimo ripasso' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).review?.currentExerciseId ?? null).not.toBeNull();
    const presented = (await client.getProject(projectId)).review!;
    expect(presented).toMatchObject({ position: 1, explainAgain: null });
    await expect(review.getByTestId('exercise-panel')).toBeVisible();
    await expect(offer).toHaveCount(0);
    await expect(review.getByRole('region', { name: 'Conversazione fra le prove' })).toHaveCount(0);

    // The trial is answered and graded as any other; after it the conversation is open again, and the offer is gone with the pass.
    await answer(presented.currentExerciseId!, 'LEFT JOIN');
    await expect.poll(async () => (await client.getProject(projectId)).review?.items[0]?.state).toBe('verified');
    await expect(review.getByRole('region', { name: 'Conversazione fra le prove' })).toBeVisible();
    await expect(offer).toHaveCount(0);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

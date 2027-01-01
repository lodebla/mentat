import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';
import { seedStudyPass } from '../../packages/testing/src/exercises';

// T21: between two review trials the learner talks with the Tutor (it explains, nothing is graded or administered); during a trial the
// conversation is not there. Asking in words to study the node takes the code's choice, not the Tutor: «Studia questo nodo» switches to
// a study session through the usual switch, and the remaining review stays not completed («Riprendi il ripasso di oggi»). The browser
// environment runs on a fixed clock: the fixture makes both recalls due by moving their schedule back, as V03 and V05 do. Every DOM
// check waits for the confirmed server state first.
const MESSAGE = 'La LEFT JOIN conserva anche le righe di sinistra senza corrispondenza.';
let generated = 0;
const itemFor = (itemId: string, targetId: string) => ({ itemId, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Domanda ${itemId}: quale join conserva tutte le righe a sinistra?`, ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' });

test('talks with the Tutor between two review trials, then a request to study switches to the node and leaves the remaining review open', async ({ page }) => {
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
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { draft?: object; targetId?: string } : {} as { draft?: object; targetId?: string };
      let args: unknown;
      if (input.model === 'tutor') {
        name = 'explain';
        tutorCalls.push(name);
        args = { conceptId: 'joins', intent: 'Spiegare senza valutare', presentation: { message: MESSAGE } };
      } else if (name === 'propose_roadmap') {
        args = { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: ['t1', 't2'].map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Riconoscere una LEFT JOIN (${id})`, requiredLevel: 2 })),
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
      } else if (name === 'submit_exercise_draft') args = { item: itemFor(`t21-e2e-${++generated}`, preparation.targetId ?? 't1') };
      else if (name === 'submit_solver_feedback') args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else args = { decision: 'keep', rationale: 'Domanda determinabile.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ id: 't21', object: 'chat.completion.chunk', created: 1, model: 't21', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"t21","object":"chat.completion.chunk","created":1,"model":"t21","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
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
    await page.getByLabel('Email').fill('t21-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-t21-browser-password');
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
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'SQL prove', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    // Two ready recall items per target: one to learn it, one for its review trial.
    for (const targetId of ['t1', 't2']) for (let index = 0; index < 2; index++) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    for (const targetId of ['t1', 't2']) {
      await expect.poll(async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted').length).toBeGreaterThanOrEqual(2);
    }

    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const answer = async (exerciseId: string, value: string) => {
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    };
    for (const [index, targetId] of ['t1', 't2'].entries()) {
      // The study exercise is one level above the highest pass: a level-1 pass, before the server's fixed clock (2026-01-02T03:04:05Z),
      // brings the recall item.
      await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date('2026-01-02T03:00:00.000Z') });
      const { refs } = await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      await expect.poll(async () => (await client.getExercise(projectId, refs.exerciseId!)).phase).toBe('awaiting_answer');
      await answer(refs.exerciseId!, 'LEFT JOIN');
      await expect.poll(async () => {
        const conversation = (await client.getProject(projectId)).conversation;
        return conversation?.status === 'idle'
          ? conversation.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.text)
          : [];
      }).toEqual(Array<string>(index + 1).fill(MESSAGE));
    }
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
    expect((await client.getReviewPlan()).projects.map(({ items }) => items.map(({ targetId }) => targetId).sort())).toEqual([['t1', 't2']]);
    const callsBeforeReview = tutorCalls.length;

    await openOnlyProject(page);
    await openTab(page, 'Ripasso');
    const review = page.getByRole('region', { name: 'Ripasso di SQL prove' });
    const between = review.getByRole('region', { name: 'Conversazione fra le prove' });
    await review.getByRole('button', { name: /^Inizia il ripasso/ }).click();
    // During the first trial: the trial alone, no conversation and no Tutor turn.
    await expect.poll(async () => (await client.getProject(projectId)).review?.currentExerciseId ?? null).not.toBeNull();
    const started = (await client.getProject(projectId)).review!;
    expect(started).toMatchObject({ status: 'started', position: 1 });
    await expect(review.getByTestId('exercise-panel')).toBeVisible();
    await expect(between).toHaveCount(0);
    expect(tutorCalls).toHaveLength(callsBeforeReview);

    // Between the two trials: the learner asks, the Tutor explains; nothing is administered, graded or advanced.
    await answer(started.currentExerciseId!, 'LEFT JOIN');
    await expect.poll(async () => (await client.getProject(projectId)).review?.items[0]?.state).toBe('verified');
    await expect(between).toBeVisible();
    const evaluatedBefore = ((await client.getProject(projectId)).exercises ?? []).length;
    await between.getByLabel('Chiedi al Tutor').fill('Perché proprio la LEFT JOIN?');
    await between.getByRole('button', { name: 'Invia' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some((entry) => entry.sessionId === started.sessionId && entry.author === 'tutor' && entry.text === MESSAGE), { timeout: 30_000 }).toBe(true);
    await expect(between.getByRole('list', { name: 'Conversazione del ripasso' }).getByText(MESSAGE)).toBeVisible();
    const explained = await client.getProject(projectId);
    expect(explained.review).toMatchObject({ reviewId: started.reviewId, status: 'started', position: 1, currentExerciseId: started.currentExerciseId });
    expect((explained.exercises ?? []).length).toBe(evaluatedBefore);
    expect(tutorCalls).toHaveLength(callsBeforeReview + 1);

    // «Voglio studiare questo nodo»: the code proposes the choice without the Tutor; the learner picks the node of the review.
    await between.getByLabel('Chiedi al Tutor').fill('Voglio studiare questo nodo');
    await between.getByRole('button', { name: 'Invia' }).click();
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.nextStep?.reason ?? null, { timeout: 30_000 }).toBe('learner_request');
    expect(tutorCalls).toHaveLength(callsBeforeReview + 1);
    await between.getByRole('region', { name: 'Passo richiesto' }).getByRole('button', { name: 'Studia questo nodo: Join' }).click();
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.focus.sessions.find((session) => session.sessionId === snapshot.focus.activeSessionId)?.kind ?? null;
    }).toBe('study');
    const switched = await client.getProject(projectId);
    expect(switched.focus.sessions.find((session) => session.sessionId === switched.focus.activeSessionId)).toMatchObject({ nodeId: 'joins', status: 'active' });
    expect(switched.focus.sessions.find((session) => session.sessionId === started.sessionId)).toMatchObject({ kind: 'review', status: 'suspended' });
    expect(switched.review).toMatchObject({ reviewId: started.reviewId, status: 'started', endReason: null });
    expect(switched.review!.items.filter((item) => item.state === 'pending')).toHaveLength(1);
    expect((await client.getReviewPlan()).projects.find((entry) => entry.projectId === projectId)?.status).toBe('started');
    // The study view opens on the node; the review waits for «Riprendi il ripasso di oggi», with no new trial.
    await expect(page.getByTestId('study-active-node')).toHaveText('Nodo attivo: Join');
    await page.getByRole('dialog', { name: 'Vista della roadmap' }).getByRole('button', { name: 'Roadmap', exact: true }).click();
    await openTab(page, 'Ripasso');
    await expect(review.getByRole('button', { name: 'Riprendi il ripasso di oggi' })).toBeAttached();
    expect((switched.exercises ?? []).length).toBe(evaluatedBefore);
  } finally {
    const closed = once(provider, 'close'); provider.close(); await closed;
  }
});

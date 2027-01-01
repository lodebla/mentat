import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { admit, teach } from '../fixtures/adaptive';
import { createDatabase } from '../../packages/db/src/index';
import type { ReconstructedMemoryState } from '../../packages/engine/src/memory';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { administerExercise, seedStudyPass, tutorTurnDone } from '../../packages/testing/src/exercises';

test.use({ trace: 'off' });

test('H09: /recall con un ricordo scaduto e uno futuro non tocca piano, memoria FSRS ed evidenze', async ({ page }) => {
  const attempt = 'Moltiplico il lato per quattro?';
  const note = 'Ho confuso area e perimetro.';
  let tutorCalls = 0;
  const provider = await startProvider((kind) => {
    if (kind === 'tutor') return teach(`Considera le misure del quadrato. Passo ${++tutorCalls}.`);
  });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h09-memoria@example.test', topic: 'Misure del quadrato' });
    await expect(chat.getByText('Considera le misure del quadrato. Passo 1.')).toBeVisible();
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    const { projectId } = (await client.listProjects())[0]!;
    const sessionId = (await client.getProject(projectId)).focus.activeSessionId;
    const studied = new Map<string, string>();
    for (const targetId of ['a1', 'a2']) {
      await admit(pool, projectId, targetId, 'recall');
      await seedStudyPass(process.env.DATABASE_URL!, { projectId, targetId, at: new Date('2026-01-02T03:00:00.000Z') });
      const { refs } = await administerExercise(client, projectId, { commandId: newCommandId(), targetId });
      const exerciseId = refs.exerciseId!;
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
        answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 'formula', value: 'lato per lato' }] } } });
      // Only the first of the two exercises asks for the difficulty.
      if (targetId === 'a1') {
        await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
        await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      }
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
      const evaluated = await client.getExercise(projectId, exerciseId);
      if (evaluated.phase !== 'evaluated') throw new Error(evaluated.phase);
      expect(evaluated).toMatchObject({ sessionId, item: { level: 2 }, evidence: { outcome: 'pass', recallOutcome: 'success', fsrsRating: 3 } });
      studied.set(targetId, evaluated.evidence.evidenceId);
    }
    await tutorTurnDone(client, projectId);

    await admit(pool, projectId, 'a1', 'recall');
    const moved = await pool.query(
      `UPDATE target_memory_states
       SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', memory->'lastMemoryReviewAt'), '{lastMemoryReviewAt}',
         to_jsonb(to_char(((memory->>'lastMemoryReviewAt')::timestamptz - interval '1 day') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
       WHERE project_id = $1 AND target_id = 'a1' AND memory->>'status' = 'scheduled'`, [projectId]);
    expect(moved.rowCount).toBe(1);
    await reloadConversation(page);
    const editor = chat.getByLabel('Messaggio al Tutor');
    await expect(editor).toBeVisible();
    const observed = async () => {
      const project = await client.getProject(projectId);
      const states = await pool.query<{ memory: ReconstructedMemoryState }>(
        'SELECT memory FROM target_memory_states WHERE project_id=$1 ORDER BY target_id', [projectId]);
      const evidences = await pool.query(
        'SELECT id, target_id, outcome, recall_outcome, fsrs_rating FROM exercise_evidences WHERE project_id=$1 ORDER BY id', [projectId]);
      return { plan: await client.getReviewPlan(), states: states.rows.map((row) => row.memory), memory: project.memory,
        evidences: evidences.rows, exercises: project.exercises, review: project.review, conversation: project.conversation, focus: project.focus.activeSessionId };
    };

    const before = await observed();
    expect(before.focus).toBe(sessionId);
    expect(before.review).toBeUndefined();
    expect(before.plan.projects).toMatchObject([{ projectId, status: 'proposed', items: [{ targetId: 'a1', conceptId: 'a', level: 2, reason: 'due' }] }]);
    expect(before.states.map((state) => state.targetId)).toEqual(['a1', 'a2']);
    for (const state of before.states) {
      if (state.status !== 'scheduled') throw new Error(`Memoria assente per ${state.targetId}`);
      expect(state.supportEvidenceIds).toEqual([studied.get(state.targetId)]);
      expect(state.stability).toBeGreaterThan(0);
      expect(Date.parse(state.dueAt) > Date.parse(before.plan.calculatedAt)).toBe(state.targetId === 'a2');
    }

    const dialog = page.getByRole('dialog', { name: 'Richiamo a memoria' });
    const open = chat.getByTestId('tutor-send');
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET' || [attempt, note].some((text) => request.url().includes(encodeURIComponent(text)))) {
        requests.push(new URL(request.url()).pathname);
      }
    });
    const calls = tutorCalls;

    for (const text of [attempt, '']) {
      await editor.fill('/recall');
      await expect(open).toHaveAttribute('aria-haspopup', 'dialog');
      await open.click();
      if (text) await dialog.getByLabel('Cosa ricordi?', { exact: true }).fill(text);
      await dialog.getByRole('button', { name: text ? 'Fissa il tentativo' : 'Non ricordo' }).click();
      await dialog.getByLabel('Cosa vuoi correggere o verificare?', { exact: true }).fill(note);
      await dialog.getByRole('button', { name: 'Rileggi la chat' }).click();
      await page.getByRole('button', { name: 'Chiudi il richiamo' }).click();
      await expect(editor).toBeFocused();
      expect(await observed()).toEqual(before);
      expect(tutorCalls).toBe(calls);
      expect(requests).toEqual([]);
    }
    const saved = await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]));
    const snapshot = JSON.stringify(await client.getProject(projectId));
    for (const text of [attempt, note]) {
      expect(saved).not.toContain(text);
      expect(snapshot).not.toContain(text);
    }
  } finally {
    await pool.end();
    await provider.close();
  }
});

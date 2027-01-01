import { expect, test } from './support/audited-test';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { admit } from '../fixtures/adaptive';
import { openStudy, startProvider } from './support/fixtb-study';

test('una verifica diretta senza chat sospende la lezione fino al verdetto, anche dopo la risposta', async ({ page, context }) => {
  test.setTimeout(110_000);
  const text = 'Per calcolare l’area del quadrato moltiplica il lato per sé stesso.';
  const step = {
    passage: 1, support: 'moltiplica il lato per sé stesso', explanation: 'Puoi contare le righe e le colonne di un pavimento quadrato.',
    question: 'Una stanza quadrata raddoppia il lato. Quante piastrelle servono rispetto a prima? Perché?',
    check: 'Controlla come cambiano entrambe le dimensioni.',
  };
  let calls = 0;
  const provider = await startProvider((_, body) => {
    if (!body.includes('submit_lesson')) return;
    calls++;
    return { name: 'submit_lesson', args: { steps: [step] } };
  });
  const db = createDatabase(process.env.DATABASE_URL!).pool;
  try {
    const study = await openStudy(page, provider, { email: 'autonoma@example.test', topic: 'Misurare una superficie' });
    await expect(study.getByText('Va bene.', { exact: true })).toBeVisible();
    const cookie = (await context.cookies()).map(c => `${c.name}=${c.value}`).join('; ');
    const peer = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (url, init) => {
      const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(url, { ...init, headers });
    } });
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const project = () => peer.getProject(projectId);
    const { focus } = await project();
    const c = (name: string) => page.getByTestId(`notebook-${name}`);
    const reader = c('reader-text');
    const dialog = c('lesson');
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await c('appunti').click(); await c('editor').fill(text); await c('save').click();
    await expect(reader).toContainText(text);
    const url = page.url();
    await peer.endSession(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
    expect((await project()).conversation?.sessionId).toBeNull();
    await admit(db, projectId, 'a1', 'recall');
    await page.goto(url); await expect(reader).toContainText(text);
    await reader.evaluate(el => getSelection()?.selectAllChildren(el));
    await c('reader-lesson').click(); await c('lesson-generate').click(); await c('lesson-try').click();
    const draft = 'Devo considerare due dimensioni.';
    await c('lesson-answer').fill(draft);
    await peer.administerExercise(projectId, { commandId: newCommandId(), targetId: 'a1', testOut: true });
    const blocked = async () => {
      await expect(dialog.getByRole('alert')).toContainText('Concludi l’esercizio');
      await expect(dialog).toContainText(draft);
      await expect(dialog).not.toContainText(step.question);
      await expect(c('lesson-compare')).toHaveCount(0);
    };
    await blocked();
    const trial = (await project()).exercises!.find(e => e.phase === 'awaiting_answer')!;
    expect(trial.sessionId).toBeNull();
    const { exerciseId } = trial;
    await peer.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 'formula', value: 'lato per lato' }] } } });
    const answered = await project();
    expect(answered.exercises).toContainEqual(expect.objectContaining({ exerciseId, phase: 'difficulty_pending' }));
    expect(answered.conversation?.exerciseInFlight).toBe(true);
    await c('lesson-back').click(); await c('lesson-open').click();
    await blocked();
    await peer.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await peer.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
    await expect(c('lesson-answer')).toHaveValue(draft);
    // Leaving the covered question exposed the reader. Resuming must not allow a new first attempt.
    await expect(c('lesson-compare')).toHaveCount(0);
    await expect(dialog.getByRole('textbox', { name: 'Rivedi la risposta' })).toBeVisible();
    await c('lesson-answer').fill('Posso rivedere il ragionamento.');
    await dialog.getByText('Primo tentativo', { exact: true }).click();
    await expect(dialog.getByText(draft, { exact: true })).toBeVisible();
    await expect(dialog).toContainText(step.check);
    expect(calls).toBe(1);
  } finally { await db.end(); await provider.close(); }
});

import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { administeredExerciseId, tutorTurnDone } from '../../packages/testing/src/index';
import { createDatabase } from '../../packages/db/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('una sola domanda prima del voto, anche con due schede e una ricarica', async ({ page }) => {
  test.setTimeout(120_000);
  const provider = await startProvider(() => teach('Controlla il calcolo dell’area.'));
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'd09@example.test', topic: 'Area del quadrato' });
    await expect(chat.getByText('Controlla il calcolo dell’area.')).toBeVisible();
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    } });
    const projectId = (await pool.query<{ id: string }>(`SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='d09@example.test'`)).rows[0]!.id;
    async function present(targetId: string, format: 'choice' | 'binary' | 'recall') {
      await admit(pool, projectId, targetId, format);
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId }, 15_000);
      const panel = page.locator(`[data-exercise-id="${exerciseId}"]`);
      await expect(panel.getByTestId('exercise-submit')).toBeVisible();
      return { exerciseId, panel };
    }

    const first = await present('a1', 'choice');
    await first.panel.getByLabel('Sei', { exact: true }).check();
    await expect(first.panel.getByRole('combobox')).toHaveCount(0);
    await first.panel.getByTestId('exercise-submit').click();
    await expect(first.panel.getByRole('group', { name: /difficile/ })).toBeFocused();
    await expect(first.panel.getByTestId('exercise-result')).toHaveCount(0);
    await reloadConversation(page);
    await first.panel.getByRole('button', { name: 'Salta', exact: true }).click();
    await expect(first.panel.getByRole('heading', { name: 'Errata' })).toBeVisible();

    const second = await present('a2', 'choice');
    await reloadConversation(page);
    const other = await page.context().newPage();
    await openOnlyProject(other);
    await other.getByRole('button', { name: 'Apri conversazione' }).click();
    const draft = other.locator(`[data-exercise-id="${second.exerciseId}"]`);
    await draft.getByLabel('Nove', { exact: true }).check();
    await draft.getByRole('combobox', { name: /punteggio/ }).selectOption('100');
    await second.panel.getByLabel('Sei', { exact: true }).check();
    const estimate = second.panel.getByRole('combobox', { name: /punteggio/ });
    await estimate.selectOption('70');
    await second.panel.getByLabel('Nove', { exact: true }).check();
    await expect(estimate).toHaveValue('skip');
    await estimate.selectOption('0');
    await estimate.press('Control+Enter');
    await expect(second.panel.getByTestId('exercise-estimate')).toContainText('era 0%');
    await expect(draft.getByRole('alert')).toContainText('La tua bozza è stata scartata');
    await expect(draft.getByTestId('exercise-estimate')).toContainText('era 0%');
    await other.close();
    expect(await client.getExercise(projectId, second.exerciseId)).toMatchObject({
      phase: 'evaluated', confidence: 0, difficulty: { reason: 'not_asked' }, evidence: { outcome: 'pass' },
    });

    const third = await present('a1', 'binary');
    await third.panel.getByLabel('Falso', { exact: true }).check();
    await third.panel.getByRole('combobox', { name: /punteggio/ }).selectOption({ label: 'Non so stimarlo' });
    await third.panel.getByTestId('exercise-submit').click();
    await expect(third.panel.getByRole('heading', { name: 'Errata' })).toBeVisible();
    expect(await client.getExercise(projectId, third.exerciseId)).toMatchObject({ confidence: 'cannot_say', difficulty: { reason: 'not_asked' } });

    const fourth = await present('a2', 'recall');
    await fourth.panel.getByLabel('Spazio formula').fill('lato per lato');
    await expect(fourth.panel.getByRole('combobox')).toHaveCount(0);
    await fourth.panel.getByTestId('exercise-submit').click();
    await fourth.panel.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(fourth.panel.getByRole('heading', { name: 'Corretta' })).toBeVisible();
    await tutorTurnDone(client, projectId);
    // A suggested prediction counts only once the learner makes one: these results follow another strategy.
    await pool.query("UPDATE study_guidance SET technique='retrieval' WHERE project_id=$1", [projectId]);
    expect((await client.getPersonalDashboard({ projectId })).experience.perceivedDifficulty).toMatchObject({ sampleSize: 0, skipped: 1, uncertain: 1 });
    await page.setViewportSize({ width: 390, height: 844 });
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    const dialog = page.getByRole('dialog', { name: 'Metodo di studio' });
    await dialog.getByText('Risultati e sicurezza').click();
    await expect(dialog.getByText(/Stima media prima della correzione/)).toContainText('0%. Risultato medio 100%. Stime confrontate: 1.');
    await expect(dialog.getByText(/in tutto/).first()).toBeVisible();
    expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(chat.getByRole('button', { name: 'Metodo di studio' })).toBeFocused();

    const fifth = await present('a1', 'binary');
    await fifth.panel.getByLabel('Falso', { exact: true }).check();
    await fifth.panel.getByTestId('exercise-submit').click();
    await fifth.panel.getByRole('button', { name: 'Salta', exact: true }).click();
    await expect(fifth.panel.getByRole('heading', { name: 'Errata' })).toBeVisible();

    const sixth = await present('a1', 'choice');
    await sixth.panel.getByLabel('Nove', { exact: true }).check();
    await sixth.panel.getByRole('combobox', { name: /punteggio/ }).selectOption('100');
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: sixth.exerciseId,
      answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['one'] } } });
    await expect(sixth.panel.getByRole('heading', { name: 'Corretta' })).toBeVisible();
    await expect(sixth.panel.getByRole('alert')).toContainText('La tua bozza è stata scartata');
    await expect(sixth.panel.getByTestId('exercise-estimate')).toHaveCount(0);
    expect(await client.getExercise(projectId, sixth.exerciseId)).toMatchObject({ selfAssessment: 'confidence', confidence: 'not_asked' });
  } finally { await pool.end(); await provider.close(); }
});

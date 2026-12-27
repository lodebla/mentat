import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { recordStudyOutcome, teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { holdProjectRead, seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: il test-out senza domanda chiude il compito prima che torni il progetto aggiornato', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? teach('Controlla le misure.') : undefined);
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h10-prova@example.test', topic: 'Misure' });
    await expect(chat.getByText('Controlla le misure.')).toBeVisible();
    const { client, projectId, url } = await studyProject(page);
    await page.goto('about:blank');
    for (const id of ['a1', 'a2', 'a3']) await seedPassBeforeClock(projectId, id, 2);
    const project = (await pool.query<{ account_id: string; created_at: Date }>(
      'SELECT account_id, created_at FROM projects WHERE id=$1', [projectId])).rows[0]!;
    for (const offset of [2, 1]) {
      await recordStudyOutcome(pool, projectId, project.account_id, 'a1', new Date(project.created_at.getTime() - offset), 'recall', false);
    }
    await page.goto(url);
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/project');
    await editor.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Compito finale' });
    await dialog.getByRole('button', { name: /Risultato/ }).click();
    await dialog.getByRole('button', { name: 'Inizia il compito' }).click();
    const note = 'Suggerimento privato per la prova di misura';
    await dialog.getByLabel('Elaborato', { exact: true }).fill(note);
    const delayed = await holdProjectRead(page, projectId);
    try {
      await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'a' });
      expect((await client.getProject(projectId)).testOut).toMatchObject({
        status: 'running', currentExerciseId: null, explainAgain: { targetId: 'a1', label: 'Spiegami di nuovo questo' },
      });
      await expect.poll(delayed.requested).toBe(true);
      await expect(dialog).toHaveCount(0);
      expect(await page.content()).not.toContain(note);
    } finally { delayed.release(); }
    await editor.fill('/project');
    await expect(chat.getByTestId('tutor-send')).toBeDisabled();
    await editor.press('Enter');
    await expect(dialog).toHaveCount(0);
    await expect(editor).toHaveValue('/project');
  } finally {
    await pool.end();
    await provider.close();
  }
});

import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { recordStudyOutcome } from '../fixtures/adaptive';

const ask = (question: string) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } });

test('la scelta personale resta distinta dal confronto e dopo un guasto si può rispondere alla domanda nuova', async ({ page }) => {
  test.setTimeout(110_000);
  const first = 'Che cosa misuri su un segmento?';
  const second = 'Come cambia la lunghezza se unisci due segmenti uguali?';
  let calls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    calls++;
    if (calls === 1) return ask(first);
    if (calls <= 4) return { name: 'next', args: { reason: 'objective_met' } };
    if (calls === 5) return ask(second);
    return explainAnswer('Confrontiamo le lunghezze.');
  });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'ripresa-h03@example.test', topic: 'Misure' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Metodo di studio' });
    await expect(chat.locator('[data-entry-id]').getByText(first, { exact: true })).toBeVisible();
    const project = (await pool.query(`SELECT p.id, p.account_id, p.created_at FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='ripresa-h03@example.test'`)).rows[0];
    const history = await pool.connect();
    try {
      await history.query('BEGIN');
      for (let n = 20; n > 0; n--) {
        await recordStudyOutcome(history, project.id, project.account_id, 'a3', new Date(project.created_at.getTime() - n * 86_400_000), 'recall');
      }
      await history.query('COMMIT');
    } catch (error) {
      await history.query('ROLLBACK');
      throw error;
    } finally { history.release(); }
    await editor.fill('La lunghezza');
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    await dialog.getByLabel(/Confronta due strategie/).check();
    await dialog.getByRole('button', { name: 'Salva preferenze' }).click();
    await expect(dialog.getByText('Preferenze salvate.')).toBeVisible();
    const activity = dialog.getByRole('group', { name: 'Solo per questa attività' });
    await expect(activity.getByLabel('Tecnica da usare')).toHaveValue('application');
    await expect(activity).toContainText(/caso diverso.*quando usare la regola/i);
    await dialog.getByText('Come nasce il consiglio', { exact: true }).click();
    await expect(dialog.getByText(/8 riuscite su 8/)).toHaveCount(1);
    await expect(dialog.getByText('Preferenza del progetto · Adatta ai miei risultati.')).toBeVisible();
    await expect(dialog.getByText(/Assegnazione del confronto · (Richiamo attivo|Spiegazione con parole proprie)/)).toBeVisible();
    await dialog.getByLabel('Tecnica da usare').selectOption('prediction');
    const accepted = page.waitForResponse('**/commands/start_tutor');
    await dialog.getByRole('button', { name: 'Avvia attività' }).click();
    const turn = (await (await accepted).json()).refs.turnId;
    const retry = chat.getByTestId('tutor-retry-turn');
    await expect(retry).toBeVisible({ timeout: 25_000 });
    await expect(editor).toHaveValue('La lunghezza');
    const request = page.waitForRequest('**/commands/retry_tutor');
    await retry.click();
    expect((await request).postDataJSON().failedTurnId).toBe(turn);
    await expect(chat.getByText('Tecnica scelta · Previsione prima della spiegazione')).toHaveCount(1);
    const destination = chat.getByRole('group', { name: 'Destinazione della bozza' });
    await destination.getByRole('button', { name: 'Alla nuova' }).click();
    await expect(editor).toBeFocused();
    await editor.fill('La lunghezza raddoppia.');
    await editor.press('Enter');
    await expect(chat.getByText('Confrontiamo le lunghezze.', { exact: true })).toBeVisible();
    const reply = await pool.query(`SELECT q.question FROM tutor_entries a JOIN tutor_entries q ON q.id=a.reply_to_entry_id
      WHERE a.project_id=$1 AND a.author='learner' AND a.text=$2`, [project.id, 'La lunghezza raddoppia.']);
    expect(reply.rows).toEqual([{ question: second }]);
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${first}` })).toBeVisible();
  } finally { await pool.end(); await provider.close(); }
});

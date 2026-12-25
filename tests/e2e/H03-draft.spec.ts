import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import { createDatabase } from '../../packages/db/src/index';
import { teach } from '../fixtures/adaptive';

const ask = (question: string) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } });

test('una seconda attività senza domanda non decide dove inviare la bozza', async ({ page }) => {
  const first = 'Quanti lati ha il quadrato?';
  const second = 'Come cambia il perimetro se raddoppi il lato?';
  const example = 'Un triangolo di lati tre, quattro e cinque ha perimetro dodici.';
  const draft = 'Ha quattro lati.';
  const responses = [ask(first), ask(second), teach(example), explainAnswer('Ripartiamo dal quadrato.')];
  const provider = await startProvider((kind) => kind === 'tutor' ? responses.shift() : undefined);
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'bozza-h03@example.test', topic: 'Perimetri' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const destination = chat.getByRole('group', { name: 'Destinazione della bozza' });
    const dialog = page.getByRole('dialog', { name: 'Metodo di studio' });
    const entries = chat.locator('[data-entry-id]');
    await expect(entries.getByText(first, { exact: true })).toBeVisible();
    await editor.fill(draft);
    for (const [technique, text] of [['prediction', second], ['example', example]] as const) {
      await chat.getByRole('button', { name: 'Metodo di studio' }).click();
      await dialog.getByLabel('Tecnica da usare').selectOption(technique);
      await dialog.getByRole('button', { name: 'Avvia attività' }).click();
      await expect(entries.getByText(text, { exact: true })).toBeVisible();
      await expect(destination).toBeVisible();
    }
    await reloadConversation(page);
    await expect(editor).toHaveValue(draft);
    await editor.press('Enter');
    await expect(destination.getByRole('button', { name: 'Alla precedente' })).toBeFocused();
    await expect(destination).toContainText(first);
    await expect(destination).toContainText(second);
    await expect(entries.getByText(draft, { exact: true })).toHaveCount(0);
    await destination.getByRole('button', { name: 'Alla nuova' }).click();
    await expect(chat.getByLabel('Domanda a cui rispondi')).toContainText(second);
    await editor.fill('Raddoppia anche il perimetro.');
    await editor.press('Enter');
    await expect(entries.getByText('Ripartiamo dal quadrato.', { exact: true })).toBeVisible();
    const replies = await pool.query(`SELECT r.text, q.question FROM tutor_entries r JOIN tutor_entries q ON q.id=r.reply_to_entry_id
      JOIN projects p ON p.id=r.project_id JOIN accounts a ON a.id=p.account_id
      WHERE a.email='bozza-h03@example.test' AND r.author='learner'`);
    expect(replies.rows).toEqual([{ text: 'Raddoppia anche il perimetro.', question: second }]);
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${first}` })).toBeVisible();
  } finally { await pool.end(); await provider.close(); }
});

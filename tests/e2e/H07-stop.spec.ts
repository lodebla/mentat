import { test, expect } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('H07: dopo Ferma si può scegliere un esercizio senza riprendere la risposta interrotta', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const responding = Promise.withResolvers<void>();
  let first = true;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (first) {
      first = false;
      return teach('Per l’area moltiplica i lati.');
    }
    responding.resolve();
    return { ...teach('Un rettangolo ha quattro lati.'), hold: release.promise };
  }, { targetStatements: ['Alfa 1', 'Alfa 1', 'Alfa 3'] });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    await page.setViewportSize({ width: 1600, height: 900 });
    const chat = await openStudy(page, provider, { email: 'stop-practice@example.test', topic: 'Area dopo Ferma' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Per l’area moltiplica i lati.' })).toBeVisible();
    const projectId = (await pool.query(`SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='stop-practice@example.test'`)).rows[0].id;
    await admit(pool, projectId, 'a1', 'reserve');
    await admit(pool, projectId, 'a1');
    const editor = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Esercizi del nodo' });
    const sameName = dialog.getByRole('button', { name: /^Alfa 1/ });
    await editor.fill('/practice Alfa 1');
    await editor.press('Enter');
    await expect(sameName).toHaveCount(2);
    await dialog.getByRole('button', { name: /Alfa 1 Obiettivo 2/ }).click();
    await expect(dialog.getByRole('heading', { name: 'Obiettivo 2 · Alfa 1' })).toBeFocused();
    await page.route('**/commands/waiting_practice', (route) => route.abort('connectionreset'), { times: 1 });
    await dialog.getByRole('button', { name: 'Allenati senza voto' }).click();
    await expect(dialog.getByRole('button', { name: 'Riprova la stessa richiesta' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(chat.getByRole('button', { name: 'Riprova la stessa richiesta' })).toBeVisible();
    await editor.fill('E per il rettangolo?');
    await editor.press('Enter');
    await responding.promise;
    await chat.getByRole('button', { name: 'Ferma', exact: true }).click();
    await expect(chat.getByText('risposta interrotta · fermata da te', { exact: true })).toBeVisible();
    release.resolve();
    await expect(chat.getByRole('button', { name: 'Riprova la stessa richiesta' })).toHaveCount(0);
    await editor.fill('/practice Alfa 1');
    await expect(chat.getByTestId('tutor-send')).toBeEnabled();
    await editor.press('Enter');
    await dialog.getByRole('button', { name: /Alfa 1 Obiettivo 1/ }).click();
    await expect(dialog.getByRole('heading', { name: 'Obiettivo 1 · Alfa 1' })).toBeFocused();
    await dialog.getByRole('button', { name: 'Allenati senza voto' }).click();
    const question = chat.getByRole('region', { name: 'Allenamento facoltativo' });
    await expect(question).toContainText('Alfa 1');
    expect((await pool.query('SELECT target_id FROM exercise_preparations WHERE work_id IN (SELECT work_id FROM waiting_practices WHERE project_id=$1)', [projectId])).rows).toEqual([{ target_id: 'a1' }]);
    await question.getByRole('button', { name: 'Salta' }).click();
    await page.getByTestId('practice-start-a1').click();
    await expect(page.getByTestId('exercise-panel').getByText('Un triangolo ha tre lati?')).toBeVisible();
  } finally { release.resolve(); await pool.end(); await provider.close(); }
});

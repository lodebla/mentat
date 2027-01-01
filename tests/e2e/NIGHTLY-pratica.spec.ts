import { test, expect } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('un allenamento chiesto resta aperto se disattivo quelli proposti, non dà un voto e lascia la domanda per la prova', async ({ page }) => {
  test.setTimeout(120_000);
  const provider = await startProvider(() => teach('Per l’area moltiplica il lato per se stesso.'));
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    await page.setViewportSize({ width: 1600, height: 900 });
    const chat = await openStudy(page, provider, { email: 'percorso-pratica@example.test', topic: 'Piastrelle' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Per l’area moltiplica il lato per se stesso.' })).toBeVisible();
    const projectId = (await pool.query("SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='percorso-pratica@example.test'")).rows[0].id;
    const reserved = await admit(pool, projectId, 'a2', 'reserve');
    const trained = await admit(pool, projectId, 'a2');
    const panel = chat.getByRole('region', { name: 'Allenamento facoltativo' });
    const dialog = page.getByRole('dialog', { name: 'Esercizi del nodo' });
    const choose = async () => {
      const editor = chat.getByLabel('Messaggio al Tutor');
      await editor.fill('/practice Alfa 2');
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await editor.press('Enter');
      await dialog.getByRole('button', { name: /^Alfa 2/ }).click();
    };
    await choose();
    await dialog.getByRole('button', { name: 'Allenati senza voto' }).click();
    await expect(panel.getByLabel('Nove')).toBeVisible();

    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    const method = page.getByRole('dialog', { name: 'Metodo di studio' });
    await method.getByTestId('study-waiting').uncheck();
    await method.getByRole('button', { name: 'Salva preferenze' }).click();
    await expect(method.getByText('Preferenze salvate.')).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await panel.getByLabel('Nove').check();
    await panel.getByRole('button', { name: 'Controlla' }).click();
    await expect(panel.getByRole('status')).toContainText('Corretto.');
    await panel.getByRole('button', { name: 'Chiudi allenamento' }).click();
    expect((await pool.query('SELECT work_id, status, outcome FROM waiting_practices WHERE project_id=$1', [projectId])).rows)
      .toEqual([{ work_id: trained, status: 'checked', outcome: 'pass' }]);
    expect((await pool.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);

    await choose();
    await dialog.getByRole('button', { name: 'Inizia la prova valutata', exact: true }).click();
    await expect(page.getByTestId('exercise-panel').getByText('Un triangolo ha tre lati?')).toBeVisible();
    expect((await pool.query("SELECT item->>'itemId' AS item FROM exercise_administrations WHERE project_id=$1", [projectId])).rows).toEqual([{ item: reserved }]);
  } finally { await pool.end(); await provider.close(); }
});

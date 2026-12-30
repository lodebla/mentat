import { test, expect } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('dopo Ferma recupera la correzione senza reinviare e non la attribuisce al turno successivo', async ({ page }) => {
  test.setTimeout(155_000);
  const gate = Promise.withResolvers<void>();
  const provider = await startProvider((_kind, body) => body.includes('Ora con lato sei') ? teach('Con lato sei ottieni trentasei.')
    : body.includes('Quadrato di lato 5') ? { ...teach('Il risultato è venticinque.'), hold: gate.promise } : teach('Moltiplica il lato per se stesso.'));
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'attesa@example.test', topic: 'Misure quotidiane' });
    await expect(chat.getByText('Moltiplica il lato per se stesso.')).toBeVisible();
    const projectId = (await pool.query(`SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='attesa@example.test'`)).rows[0].id;
    await admit(pool, projectId, 'a1', 'reserve');
    await admit(pool, projectId, 'a1');
    const editor = chat.getByLabel('Messaggio al Tutor');
    const panel = chat.getByRole('region', { name: 'Allenamento facoltativo' });
    await editor.fill('Quadrato di lato 5?');
    await editor.press('Enter');
    await panel.getByTestId('practice-open').click();
    await panel.getByLabel('Sei').check();
    await chat.getByTestId('tutor-stop').click();
    await expect(chat.getByTestId('tutor-stop')).toHaveCount(0);
    await expect(panel).not.toContainText('Il Tutor ha risposto');
    await expect(panel.getByLabel('Sei')).toBeChecked();

    let writes = 0;
    const reads = '**/waiting-practice?*';
    await page.route(reads, (route) => writes ? route.abort('connectionreset') : route.continue());
    await page.route('**/commands/waiting_practice', async (route) => {
      writes++;
      expect((await route.fetch()).status()).toBe(200);
      await route.abort('connectionreset');
    });
    const check = panel.getByTestId('practice-check');
    await check.click();
    const refresh = panel.getByRole('button', { name: 'Aggiorna' });
    await expect(refresh).toBeVisible();
    await expect(refresh).toBeFocused();
    await expect(panel.getByRole('alert')).toBeInViewport({ ratio: 1 });
    await expect(check).toBeDisabled();
    await expect(panel.getByTestId('practice-skip')).toBeDisabled();
    await page.unroute(reads);
    await refresh.click();
    await expect(panel.getByRole('status')).toContainText('Nove');
    await expect(panel.getByRole('status')).toBeFocused();
    expect(writes).toBe(1);
    await editor.fill('Ora con lato sei?');
    await editor.press('Enter');
    await expect(chat.getByText('Con lato sei ottieni trentasei.')).toBeVisible();
    await expect(panel).toHaveCount(0);
  } finally { gate.resolve(); await pool.end(); await provider.close(); }
});

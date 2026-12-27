import { test, expect } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { createDatabase } from '../../packages/db/src/index';
import { admit, teach } from '../fixtures/adaptive';

test('H07: scelgo il punto, recupero un allenamento senza voto e passo a una prova distinta', async ({ page }) => {
  test.setTimeout(155_000);
  const question = 'Quale misura del quadrato useresti?';
  const turns = [teach('Per l’area moltiplica il lato per se stesso.'), {
    name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } },
  }];
  const provider = await startProvider(() => turns.shift() ?? teach('Confronta il risultato con il numero di lati.'));
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    await page.setViewportSize({ width: 1600, height: 900 });
    const chat = await openStudy(page, provider, { email: 'practice@example.test', topic: 'Area del quadrato' });
    await expect(chat.getByRole('paragraph').filter({ hasText: 'Per l’area moltiplica il lato per se stesso.' })).toBeVisible();
    const projectId = (await pool.query(`SELECT p.id FROM projects p JOIN accounts a ON p.account_id=a.id WHERE a.email='practice@example.test'`)).rows[0].id;
    await admit(pool, projectId, 'a1', 'reserve');
    await admit(pool, projectId, 'a1', 'binary');
    await admit(pool, projectId, 'a2', 'reserve');
    await admit(pool, projectId, 'a2');
    const editor = chat.getByLabel('Messaggio al Tutor');
    const send = chat.getByTestId('tutor-send');
    const dialog = page.getByRole('dialog', { name: 'Esercizi del nodo' });
    const search = dialog.getByRole('searchbox');
    const goal = (n: number) => dialog.getByRole('button', { name: new RegExp(`^Alfa ${n}`) });
    const train = dialog.getByRole('button', { name: 'Allenati senza voto' });
    const trial = dialog.getByRole('button', { name: 'Inizia la prova valutata', exact: true });
    const side = page.getByTestId('practice-start-a1');
    const panel = chat.getByRole('region', { name: 'Allenamento facoltativo' });
    const graded = page.getByTestId('exercise-panel');
    const open = async (input: string) => {
      await editor.fill(input);
      await expect(send).toBeEnabled();
      await editor.press('Enter');
      await expect(search).toBeFocused();
    };
    await editor.fill('Fammi una domanda.');
    await editor.press('Enter');
    await expect(chat.getByRole('paragraph').filter({ hasText: question }).first()).toBeVisible();
    await expect(side).toBeEnabled();
    const actions: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && /\/commands\/(waiting_practice|administer_exercise|send_tutor_message)$/.test(request.url())) {
        actions.push(request.postDataJSON().commandId);
      }
    });
    await editor.fill('/practice Alfa\n2');
    await expect(send).toBeDisabled();
    await open('/practice alFA');
    await expect(search).toHaveValue('alFA');
    await expect(dialog.getByRole('listitem')).toHaveCount(3);
    await search.fill('Beta');
    await expect(dialog.getByText(/Nessun obiettivo trovato/)).toBeVisible();
    await dialog.getByRole('button', { name: 'Mostra tutti gli obiettivi' }).click();
    await goal(3).click();
    await expect(dialog.getByText(/Chiedi prima al Tutor/)).toBeVisible();
    await expect(train).toHaveCount(0);
    await expect(trial).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Lo so già, inizia la prova valutata' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('/practice alFA');
    expect(actions).toEqual([]);

    const other = await page.context().newPage();
    await other.setViewportSize({ width: 1600, height: 900 });
    await other.goto(page.url());
    await expect(other.getByTestId('practice-start-a1')).toBeEnabled();
    await page.setViewportSize({ width: 360, height: 740 });
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await open('/practice Alfa 2');
    await expect(dialog.getByRole('listitem')).toHaveCount(1);
    await search.press('Tab');
    await expect(goal(2)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(dialog.getByRole('heading', { name: 'Alfa 2' })).toBeFocused();
    await expect(dialog.getByText('La scelta non risponde alla domanda del Tutor.')).toBeVisible();
    await expect(trial).toBeVisible();
    await expect(train).toBeVisible();
    expect(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    expect(actions).toEqual([]);

    await page.route('**/waiting-practice?*', (route) =>
      actions.length < 2 ? route.abort('connectionreset') : route.continue());
    await page.route('**/commands/waiting_practice', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await route.abort('connectionreset');
    }, { times: 1 });
    await train.click();
    const retry = dialog.getByRole('button', { name: 'Riprova la stessa richiesta' });
    await expect(retry).toBeVisible();
    await expect(retry).toBeFocused();
    await expect(trial).toBeDisabled();
    await expect(other.getByRole('region', { name: 'Allenamento facoltativo' })).toContainText('Alfa 2');
    await expect(other.getByTestId('practice-start-a1')).toBeDisabled();
    await other.getByRole('button', { name: 'Roadmap', exact: true }).click();
    const node = other.getByTestId(`roadmap-node-detail-${projectId}-a`);
    await expect(node).toBeVisible();
    if (await node.getAttribute('aria-expanded') !== 'true') await node.click();
    const testOut = other.getByRole('region', { name: 'Test-out del nodo' });
    await testOut.getByRole('button', { name: 'Test-out del nodo' }).click();
    await expect(testOut.getByRole('status')).toContainText('Finiscila o saltala nella chat.');
    await expect(testOut.getByTestId('exercise-panel')).toHaveCount(0);
    const snapshot = `**/api/projects/${projectId}`;
    await page.route(snapshot, (route) => route.abort('connectionreset'));
    await retry.click();
    await expect(dialog).toHaveCount(0);
    await expect(panel).toContainText('Alfa 2');
    await expect(panel.getByLabel('Nove')).toBeVisible();
    await expect(panel.getByRole('paragraph').filter({ hasText: 'Alfa 2' })).toBeFocused();
    await expect(panel.getByLabel('Nove')).toBeInViewport();
    await expect(panel.getByRole('alert')).toHaveCount(0);
    await page.unroute('**/waiting-practice?*');
    const reread = chat.getByRole('button', { name: 'Aggiorna senza reinviare' });
    await expect(reread).toBeVisible();
    await page.unroute(snapshot);
    await reread.click();
    await expect(reread).toHaveCount(0);
    expect(actions).toHaveLength(2);
    expect(actions[0]).toBe(actions[1]);
    await expect(chat.getByTestId('tutor-ask-exercise')).toBeDisabled();
    await other.close();
    await page.reload();
    await expect(panel.getByLabel('Nove')).toBeVisible();
    await panel.getByLabel('Sei').check();
    await panel.getByRole('button', { name: 'Controlla' }).click();
    await expect(panel.getByRole('status')).toContainText('Nove');
    await expect(panel.getByRole('status')).toBeFocused();
    await expect(panel.getByText(/area di un quadrato di lato 3/)).toBeVisible();
    await expect(panel.getByRole('status')).toContainText('Quale indizio');
    await expect(chat.getByText(question, { exact: true }).first()).toBeVisible();
    await panel.getByRole('button', { name: 'Chiudi allenamento' }).click();
    expect((await pool.query('SELECT 1 FROM exercise_evidences WHERE project_id=$1', [projectId])).rowCount).toBe(0);
    expect((await pool.query('SELECT 1 FROM waiting_practices WHERE project_id=$1', [projectId])).rowCount).toBe(1);

    await open('/practice Alfa 1');
    await goal(1).click();
    await page.route('**/commands/waiting_practice', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await expect(panel).toContainText('Alfa 1');
      await route.abort('connectionreset');
    }, { times: 1 });
    await train.click();
    const skip = panel.getByRole('button', { name: 'Salta' });
    await expect(skip).toBeEnabled();
    await expect(panel.getByRole('paragraph').filter({ hasText: 'Alfa 1' })).toBeFocused();
    await expect(chat.getByRole('button', { name: 'Riprova la stessa richiesta' })).toHaveCount(0);
    await skip.click();
    await expect(panel).toHaveCount(0);
    await expect(chat.getByTestId('tutor-ask-exercise')).toBeEnabled();

    const refusalReady = Promise.withResolvers<void>();
    const releaseRefusal = Promise.withResolvers<void>();
    await page.route('**/commands/waiting_practice', async (route) => {
      const response = await route.fetch();
      expect(response.status()).toBe(409);
      refusalReady.resolve();
      await releaseRefusal.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await open('/practice Alfa 2');
    await goal(2).click();
    await train.click();
    try {
      await refusalReady.promise;
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await page.route(snapshot, (route) => route.abort('connectionreset'));
    } finally { releaseRefusal.resolve(); }
    await expect(reread).toBeVisible();
    await expect(chat.getByRole('alert').filter({ hasText: 'Non ci sono altre domande brevi' })).toBeVisible();
    await page.unroute(snapshot);
    const posted = actions.length;
    await reread.click();
    await expect(reread).toHaveCount(0);
    expect(actions).toHaveLength(posted);
    await expect(chat.getByText(/Non ci sono altre domande brevi/)).toBeInViewport();
    await chat.getByRole('button', { name: 'Nascondi avviso' }).click();
    await expect(chat.getByText(/Non ci sono altre domande brevi/)).toHaveCount(0);

    await open('/practice Alfa 2');
    await goal(2).click();
    await train.click();
    await expect(dialog.getByText(/Non ci sono altre domande brevi/)).toBeVisible();
    await expect(dialog.getByText(/Non ci sono altre domande brevi/)).toBeFocused();
    await expect(train).toBeDisabled();
    await expect(trial).toBeEnabled();
    const dismiss = dialog.getByRole('button', { name: 'Nascondi avviso' });
    await expect(dismiss).toBeInViewport();
    expect(await dismiss.evaluate((button) => {
      const label = document.createRange();
      label.selectNodeContents(button);
      return label.getClientRects().length;
    })).toBeLessThanOrEqual(2);
    await expect(graded).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await dialog.getByRole('button', { name: 'Cambia obiettivo' }).click();
    await expect(search).toBeFocused();
    await expect(search).toHaveValue('Alfa 2');
    await goal(2).click();
    await trial.click();
    await expect(graded.getByText('Un triangolo ha tre lati?')).toBeVisible();
    await expect(graded.getByRole('heading', { level: 3 }).first()).toBeFocused();
    await expect(dialog).toHaveCount(0);
    await expect(graded.getByLabel('Nove')).toHaveCount(0);
    await graded.getByLabel('Vero', { exact: true }).check();
    await graded.getByRole('button', { name: 'Invia', exact: true }).click();
    await graded.getByRole('button', { name: 'Non so dirlo', exact: true }).click();
    await expect(graded.getByText('Corretta', { exact: true })).toBeVisible();
    await expect(chat.getByText('Confronta il risultato con il numero di lati.')).toBeVisible();
    expect((await pool.query('SELECT target_id, outcome FROM exercise_evidences WHERE project_id=$1', [projectId])).rows).toEqual([{ target_id: 'a2', outcome: 'pass' }]);
  } finally { await pool.end(); await provider.close(); }
});

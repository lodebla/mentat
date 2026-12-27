import { readFile } from 'node:fs/promises';
import { createDatabase } from '../../packages/db/src/index';
import { newCommandId } from '../../packages/sdk/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { carriesText, holdProjectRead, passArea, seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: il compito si riprende dopo una ricarica, non misura il ricordo e si ferma se manca una prova', async ({ page }) => {
  const product = 'Per il posatore\nOrdina 24 piastrelle di lato 50 cm per il locale da 6 m².';
  const prediction = 'Mi aspetto 6 m² coperti. Controllo sul disegno in scala.';
  const adaptation = 'Per il posatore\nManca il formato da 50 cm. Ordina 96 piastrelle di lato 25 cm.';
  const reason = 'Dimezzare il lato riduce l’area di ogni pezzo a un quarto.';
  const observation = 'Il disegno conferma la superficie ma mostra due tagli. Aggiungo uno scarto.';
  const criteria = ['Misurare la superficie del locale', 'Calcolare l’area del quadrato', 'Stimare il numero di pezzi'] as const;
  let calls = 0;
  const provider = await startProvider((kind) => kind === 'tutor' ? teach(`Verifica le misure. Passo ${++calls}.`) : undefined,
    { targetStatements: criteria });
  const { pool } = createDatabase(process.env.DATABASE_URL!);
  try {
    const chat = await openStudy(page, provider, { email: 'h10-prodotto@example.test', topic: 'Pavimentare un locale' });
    await expect(chat.getByText('Verifica le misure. Passo 1.')).toBeVisible();
    const { client, projectId, url } = await studyProject(page);
    const editor = chat.getByLabel('Messaggio al Tutor');
    const open = chat.getByTestId('tutor-send');
    const dialog = page.getByRole('dialog', { name: 'Compito finale' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const field = (name: string) => dialog.getByLabel(name, { exact: true });
    const select = async () => {
      await editor.fill('/project risultato');
      await expect(open).toHaveAttribute('aria-haspopup', 'dialog');
      await editor.press('Enter');
      await dialog.getByRole('button', { name: /Risultato/ }).click();
    };
    const download = async (label: string) => {
      const file = page.waitForEvent('download');
      await button(label).click();
      return readFile(await (await file).path(), 'utf8');
    };

    await editor.fill('/project\nnon inviare');
    await expect(open).toBeDisabled();
    await editor.press('Enter');
    await expect(editor).toHaveValue('/project\nnon inviare');
    await editor.fill('/project /practice');
    await editor.press('Escape');
    await expect(editor).toHaveValue(' /practice');
    await editor.fill('/pro');
    await expect(chat.getByRole('option', { name: /^\/project / })).toBeVisible();
    await editor.press('ArrowDown');
    await expect(chat.getByRole('option', { selected: true })).toContainText('/project');
    await editor.press('Enter');
    await expect(editor).toHaveValue('/project ');
    await editor.fill('/project ignota');
    await editor.press('Enter');
    await button('Mostra tutte').click();
    await dialog.getByRole('button', { name: /Risultato/ }).click();
    await expect(dialog).toContainText('Da completare');
    await expect(button('Inizia il compito')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(editor).toBeFocused();
    expect(calls).toBe(1);

    await page.goto('about:blank');
    for (const targetId of ['a1', 'a3']) await seedPassBeforeClock(projectId, targetId, 2);
    const exerciseId = await passArea(pool, client, projectId, 'a2');
    await page.goto(url);
    await expect(editor).toBeVisible();
    const facts = async () => {
      const snapshot = await client.getProject(projectId);
      const evidence = await pool.query('SELECT id, target_id, outcome, recall_outcome, fsrs_rating FROM exercise_evidences WHERE project_id=$1 ORDER BY id', [projectId]);
      const memory = await pool.query('SELECT target_id, memory FROM target_memory_states WHERE project_id=$1 ORDER BY target_id', [projectId]);
      const guidance = (await client.getStudyCoach(projectId)).active?.guidance;
      return { evidence: evidence.rows, memory: memory.rows, plan: await client.getReviewPlan(), transfer: guidance?.transfer,
        conversation: snapshot.conversation, focus: snapshot.focus, exercises: snapshot.exercises, calls };
    };
    const before = await facts();
    expect(before.memory).toMatchObject([{ target_id: 'a2', memory: { status: 'scheduled' } }]);
    expect(before.evidence).toContainEqual(expect.objectContaining({ target_id: 'a2', recall_outcome: 'success', fsrs_rating: 3 }));
    expect(before.transfer).toMatchObject({ count: 0 });
    const sent: string[] = [];
    page.on('request', (request) => {
      if (request.method() !== 'GET' || carriesText(request, [product, prediction, adaptation, reason, observation])) {
        sent.push(new URL(request.url()).pathname);
      }
    });
    await select();
    for (const criterion of criteria) await expect(dialog).toContainText(criterion);
    await field('Conserva in questa scheda').check();
    await button('Inizia il compito').click();
    await expect(dialog.getByRole('heading', { level: 3 })).toBeFocused();
    await field('Elaborato').fill(product);
    await expect(dialog).not.toContainText('dimezza il tempo');
    await field('Previsione').fill(' ...\u200B');
    await button('Fissa la prima versione').click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await field('Previsione').fill(prediction);
    await button('Fissa la prima versione').click();
    await expect(field('Elaborato')).toHaveCount(0);
    await expect(dialog).toContainText('Se il vincolo non si applica al tuo caso, dimezza il tempo');
    expect(await download('Scarica per il destinatario')).toBe(product);
    await field('Adattamento').fill(product.toUpperCase());
    await field('Motivo della scelta').fill(reason);
    await button('Fissa l’adattamento').click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await field('Adattamento').fill(adaptation);
    await button('Chiudi').click();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue('');
    expect(await facts()).toEqual(before);
    expect(sent).toEqual([]);
    await reloadConversation(page);
    await select();
    await button('Riprendi il compito').click();
    await expect(field('Adattamento')).toHaveValue(adaptation);
    await expect(field('Motivo della scelta')).toHaveValue(reason);
    await button('Fissa l’adattamento').click();
    await expect(dialog.getByText(prediction, { exact: true })).toBeVisible();
    expect(await download('Scarica per il destinatario')).toBe(adaptation);
    const pending = await download('Scarica gli appunti');
    expect(pending).toContain('Nessun riscontro registrato');
    await field('Riscontro').fill(prediction);
    await button('Registra il riscontro').click();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await field('Riscontro').fill(observation);
    await button('Registra il riscontro').click();
    await expect(dialog.getByRole('heading', { name: 'Riscontro annotato' })).toBeFocused();
    const personal = await download('Scarica gli appunti');
    for (const text of [product, prediction, adaptation, reason, observation, ...criteria]) expect(personal).toContain(text);
    expect(personal).not.toContain('Nessun riscontro registrato');
    expect(await download('Scarica per il destinatario')).toBe(adaptation);
    expect(await facts()).toEqual(before);
    expect(sent).toEqual([]);
    const delayed = await holdProjectRead(page, projectId);
    try {
      await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId, reason: 'Verificare il calcolo' });
      await expect.poll(delayed.requested).toBe(true);
      await expect(dialog).toContainText('Controllo i requisiti');
      await expect(dialog.getByText(observation)).toHaveCount(0);
      await expect(button('Scarica per il destinatario')).toHaveCount(0);
      await expect(button('Scarica gli appunti')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await select();
      await expect(dialog).toContainText('Controllo i requisiti');
      await expect(button('Riprendi il compito')).toHaveCount(0);
    } finally { delayed.release(); }
    await expect(dialog.getByText(observation)).toHaveCount(0);
    await expect(dialog.getByText(/Da riconfermare/).first()).toBeVisible();
    await expect(button('Riprendi il compito')).toHaveCount(0);
    await expect(button('Scarica gli appunti')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await select();
    await expect(dialog).toContainText('Calcolare l’area del quadrato · Da riconfermare');
    await expect(button('Inizia il compito')).toHaveCount(0);
    await expect(button('Riprendi il compito')).toHaveCount(0);
    const stored = () => page.evaluate((text) => Object.values(sessionStorage).some((value) => value.includes(text)), observation);
    expect(await stored()).toBe(true);
    await button('Elimina la copia').click();
    await button('Annulla').click();
    expect(await stored()).toBe(true);
    await expect(dialog.getByText(observation)).toHaveCount(0);
    await button('Elimina la copia').click();
    await button('Elimina il lavoro').click();
    expect(await stored()).toBe(false);
    await dialog.getByRole('button', { name: /Risultato/ }).click();
    await expect(dialog).toContainText('Da riconfermare');
    await expect(button('Elimina la copia')).toHaveCount(0);
    expect(sent).toEqual([]);
  } finally {
    await pool.end();
    await provider.close();
  }
});

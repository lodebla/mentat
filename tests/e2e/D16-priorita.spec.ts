import type { ProjectSnapshot } from '../../packages/contract/src/index';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

const question = 'Quale condizione controlleresti per prima?';
const ask = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const note = 'La replica propaga anche la cancellazione.';
const example = 'Ieri avevo il file, oggi non lo trovo più.';

test('una spiegazione da consolidare resta visibile dopo un esempio, la pratica resta privata e facoltativa', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? ask : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'd16@example.test', topic: 'Ripristino dei dati' });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const progress = async () => {
      const p: ProjectSnapshot = await (await page.request.get(`/api/projects/${projectId}`)).json();
      return { learning: p.learning, memory: p.memory, exercises: p.exercises, levels: p.studyLevels, covered: p.coveredTargets, turn: p.conversation?.turnId };
    };
    const before = await progress();
    const writes: string[] = [];
    page.on('request', r => {
      if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(r.method()) || [note, example].some(t => r.url().includes(encodeURIComponent(t)))) {
        writes.push(new URL(r.url()).pathname);
      }
    });
    const input = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Verifica privata' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const pick = (group: RegExp, name: string) => dialog.getByRole('group', { name: group }).getByRole('radio', { name, exact: true }).check();
    const start = async () => {
      await input.fill('/verify Alfa');
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await input.press('Enter');
      await button('Conferma e inizia').press('Enter');
      await dialog.getByLabel('Il tuo primo tentativo').fill('Una copia serve a recuperare una versione precedente.');
    };
    await start();
    await button('Spiega il perché').press('Enter');
    const reply = dialog.getByLabel('La tua risposta');
    await reply.fill('So che è diversa da una replica.');
    await button('Applica il concetto').press('Enter');
    await reply.fill('Scarto il metodo che richiede due server.');
    await button('Prova a insegnarlo').press('Enter');
    await reply.fill('Prima di un aggiornamento conserva una copia. Quale versione potrai recuperare?');
    await button('Termina e rivedi').press('Enter');
    await pick(/Il tuo esempio spiega/, 'Sì');
    await dialog.getByText('Risposte precedenti', { exact: true }).click();
    await pick(/scritto a memoria/, 'Sì');
    await pick(/Hai applicato la regola/, 'Sì');
    const why = /dettaglio che distingue/;
    await pick(why, 'No');
    const status = dialog.getByRole('status');
    await expect(status).toContainText(/differenza tra i due concetti.*Spiegare.*Quale condizione giustifica la tua scelta/);
    const rows = dialog.getByRole('definition');
    await expect(rows).toHaveText(['Non osservato', 'Riuscito', 'Da consolidare', 'Riuscito', 'Riuscito']);
    const practice = dialog.getByRole('textbox', { name: /Appunti di pratica/ });
    await expect(practice).toHaveCount(0);
    const teach = button('Esercitati: Insegnare');
    await teach.press('Enter');
    await expect(practice).toBeFocused();
    await practice.fill(example);
    await expect(practice).toHaveAccessibleDescription(/esempio per chi inizia/);
    await pick(why, 'Non so');
    await expect(rows.nth(2)).toHaveText('Da controllare');
    await expect(status).toContainText('In «Risposte precedenti»');
    await expect(status).not.toContainText('Quale condizione giustifica la tua scelta');
    await pick(why, 'Sì');
    await expect(status).toContainText('Cambia una condizione');
    await expect(teach).toHaveAttribute('aria-pressed', 'true');
    await expect(practice).toHaveValue(example);
    await button('Esercitati: Spiegare').press('Enter');
    await expect(practice).toHaveValue('');
    await practice.fill(note);
    await teach.press('Enter');
    await expect(practice).toHaveValue(example);
    await teach.press('Enter');
    await expect(practice).toHaveCount(0);
    await expect(teach).toBeFocused();
    await expect(status).not.toContainText(/Confermato|\/5/);
    await page.keyboard.press('Escape');
    await expect(input).toBeFocused();
    await start();
    await button('Termina e rivedi').click();
    await expect(status).toContainText('potresti aver già visto');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await teach.click();
    await expect(practice).toHaveValue('');
    await practice.fill(example);
    await button('Esercitati: Spiegare').click();
    await expect(practice).toHaveValue('');
    await practice.fill(note);
    await expect(status).toContainText('Non misurato');
    await expect(progress()).resolves.toEqual(before);
    expect(writes).toEqual([]);
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Altre azioni della sessione' }).click();
    await other.getByRole('button', { name: 'Metti in pausa' }).click();
    const copy = dialog.getByLabel('Copia il tuo testo prima di chiudere');
    await expect(copy).toHaveValue(/Una copia serve/);
    await expect(copy).not.toBeEditable();
    expect(await copy.inputValue()).toContain(`Spiegare\n${note}`);
    expect(await copy.inputValue()).toContain(`Insegnare\n${example}`);
    await expect(practice).toHaveCount(0);
    await expect(teach).toHaveCount(0);
    await other.close();
  } finally { await provider.close(); }
});

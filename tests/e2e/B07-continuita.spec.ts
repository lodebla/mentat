import { expect, test } from './support/audited-test';
import type { Notebook, SendTutorMessageRequest } from '../../packages/contract/src/index';
import { openStudy, startProvider } from './support/fixtb-study';

test('la revisione attende il collegamento e un cambio di nodo in transito conserva la bozza', async ({ page }) => {
  test.setTimeout(120_000);
  const initial = 'Prenoto il tavolo prima di uscire.';
  const revised = 'Devo scegliere prima il giorno.';
  const quote = 'Prenotazione obbligatoria.';
  const feedback = 'Quale dato devi comunicare?';
  let calls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    switch (++calls) {
      case 1: return { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message: 'Studiamo le prenotazioni.' } } };
      case 2: return { name: 'explain', args: { conceptId: 'a', intent: 'spiega', presentation: { kind: 'mancante', message: feedback } } };
      default: return { name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Ora passiamo agli orari.' } } };
    }
  }, { secondNode: true });
  const release = Promise.withResolvers<void>();
  const deliver = Promise.withResolvers<void>();
  try {
    const study = await openStudy(page, provider, { email: 'orari@example.test', topic: 'Prenotare' });
    await expect(study.getByText('Studiamo le prenotazioni.', { exact: true })).toBeVisible();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await other.getByRole('button', { name: 'Beta: disponibile' }).click();
    await page.bringToFront();
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];
    const c = (name: string) => page.getByTestId(`notebook-${name}`);
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const send = dialog.getByRole('button', { name: 'Invia spiegazione' });
    const chat = c('page').getByRole('region', { name: 'Conversazione di studio' });
    const review = chat.getByRole('button', { name: 'Rivedi la spiegazione' });
    await page.getByTestId(`study-section-notebook-${projectId}`).click();
    await c('appunti').click();
    await c('editor').fill(quote);
    await c('save').click();
    const reader = c('reader-text');
    await expect(reader).toContainText(quote);
    await reader.focus();
    await page.keyboard.press('Alt+ArrowDown');
    await c('reader-explain').click();
    await c('reader-explanation-field').fill(initial);
    await c('reader-compare').click();
    await c('page').getByRole('button', { name: 'Apri Teach Back' }).click();
    await page.route('**/notebook', async (route) => { await release.promise; await route.continue(); });
    await send.click();
    await expect(chat).toContainText(feedback);
    await expect(chat.getByRole('status').filter({ hasText: 'Controllo il collegamento al Notebook' })).toBeVisible();
    await expect(review).not.toBeVisible();
    release.resolve();
    await expect(review).toBeVisible();
    await page.unroute('**/notebook');

    const note = 'Una prenotazione, ma per quale data?';
    const receipt = Promise.withResolvers<void>();
    await page.route('**/commands/update_notebook', async (route) => {
      const response = await route.fetch();
      await receipt.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await reader.focus();
    await page.keyboard.press('Alt+ArrowDown');
    await c('reader-explain').click();
    await c('reader-explanation-field').fill(note);
    await c('reader-compare').click();
    const notification = page.waitForResponse(async (response) => response.url().endsWith('/notebook') && response.ok()
      && (await response.json() as Notebook).marks.some((mark) => mark.note === note));
    try {
      await c('reader-note').click();
      await notification;
    } finally { receipt.resolve(); }
    await expect(c('page').getByText('Spiegazione salvata come nota.', { exact: true })).toBeVisible();

    await review.click();
    const explanation = dialog.getByLabel('La tua spiegazione');
    await expect(explanation).toHaveAccessibleDescription(/non il brano/);
    await explanation.fill(revised);
    const queued = Promise.withResolvers<SendTutorMessageRequest>();
    await page.route('**/commands/send_tutor_message', async (route) => {
      queued.resolve(route.request().postDataJSON());
      await deliver.promise;
      await route.continue();
    }, { times: 1 });
    await send.click();
    const request = await queued.promise;
    await other.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(other.getByText('Ora passiamo agli orari.', { exact: true })).toBeVisible();
    await expect(c('page').getByTestId('tutor-section-heading')).toHaveText(['Alfa', 'Beta']);
    deliver.resolve();
    await expect(dialog.getByRole('alert')).toContainText('non inviata');
    await expect(explanation).toHaveValue(revised);
    await expect(explanation).not.toBeEditable();
    await expect(send).toHaveCount(0);
    const notebook: Notebook = await (await page.request.get(`/api/projects/${projectId}/notebook`)).json();
    const { sourceId, version } = notebook.sources[0]!;
    expect(request).toMatchObject({ text: revised, teachBack: { reference: { sourceId, version, start: 0, end: quote.length } } });
    expect(notebook.links).toMatchObject([{ message: initial, quote }]);
    await dialog.getByRole('button', { name: 'Riprendi lo studio' }).click();
    await chat.getByRole('button', { name: 'Teach Back', exact: true }).click();
    await expect(dialog.getByLabel('Concetto', { exact: true })).toHaveAttribute('placeholder', 'Beta');
    await expect(explanation).toHaveValue('');
    expect(calls).toBe(3);
    await other.close();
  } finally { release.resolve(); deliver.resolve(); await provider.close(); }
});

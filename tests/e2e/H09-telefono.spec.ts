import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('telefono: nessun ricordo, rilettura volontaria e nuovo tentativo separato', async ({ browser, page }) => {
  const question = 'Quale risultato garantisci al cliente?';
  const options = ['Consegna prima delle otto', 'Solo la media delle attese'];
  const provider = await startProvider((kind) => kind === 'tutor'
    ? { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, response: { kind: 'choice', options } } }
    : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'h09-telefono@example.test', topic: 'Tempi di consegna' });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const phone = await browser.newContext({ storageState: await page.context().storageState(), hasTouch: true,
      isMobile: true, viewport: { width: 320, height: 568 }, colorScheme: 'dark' });
    try {
      const tab = await phone.newPage();
      await tab.goto(page.url());
      const input = tab.getByLabel('Messaggio al Tutor');
      const choice = tab.getByRole('button', { name: options[0], exact: true });
      const dialog = tab.getByRole('dialog', { name: 'Richiamo a memoria' });
      const note = dialog.getByLabel('Cosa vuoi correggere o verificare?', { exact: true });
      const close = tab.getByRole('button', { name: 'Chiudi il richiamo' });
      await expect(choice).toBeVisible();
      await input.fill('/rec');
      await tab.getByRole('option', { name: /^\/recall / }).tap();
      await tab.getByTestId('tutor-send').tap();
      await expect(dialog).toBeVisible();
      for (const clue of [question, ...options]) expect(await dialog.ariaSnapshot()).not.toContain(clue);
      await dialog.getByRole('button', { name: 'Non ricordo' }).tap();
      await expect(dialog).toContainText('Non ricordavo');
      await expect(dialog).not.toContainText(options[0]!);
      await note.fill('Verificare il massimo.');
      await dialog.getByRole('button', { name: 'Rileggi la chat' }).tap();
      const back = tab.getByRole('button', { name: 'Torna al confronto' });
      await expect(back).toBeInViewport({ ratio: 1 });
      await expect(tab.getByText('Chat in sola lettura')).toBeInViewport({ ratio: 1 });
      await expect(choice).toBeVisible();
      await expect(choice).toBeDisabled();
      await back.tap();
      await expect(note).toHaveValue('Verificare il massimo.');
      await expect(dialog).toContainText('Non ricordavo');
      await close.tap();
      await input.fill(`/recall ${'r'.repeat(200)}`);
      await tab.getByTestId('tutor-send').tap();
      const answer = dialog.getByLabel('Cosa ricordi?', { exact: true });
      await expect(answer).toHaveValue('');
      const long = `Una stima.\n${'x'.repeat(310)}`;
      await answer.fill(long);
      await dialog.getByRole('button', { name: 'Fissa il tentativo' }).tap();
      await expect(note).toHaveValue('');
      expect(await dialog.getByTestId('recall-first').textContent()).toBe(long);
      await note.scrollIntoViewIfNeeded();
      await expect(note).toBeInViewport();
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await close.tap();
      await expect(choice).toBeVisible();
      await expect(choice).toBeEnabled();
      await expect(input).toHaveValue('');
    } finally { await phone.close(); }
  } finally { await provider.close(); }
});

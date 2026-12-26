import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const response = (presentation: object) => ({ name: 'explain', args: { conceptId: 'a', intent: 'allievo', presentation } });

test('senza regola chiede, senza soglia chiarisce, una risposta non valida si può riprovare al telefono', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const requests: string[] = [];
  const incomplete = 'Applico un supplemento oltre la soglia del contratto.';
  const final = 'Se il prezzo supera **50 euro**, aggiungo 2 euro.';
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    switch (requests.length) {
      case 1: return explainAnswer('Parliamo di tariffe.');
      case 2: return response({ kind: 'regola' });
      case 3: return response({ kind: 'dato', quote: 'oltre la soglia del contratto' });
      case 4: case 5: case 6: return response({ message: 'Hai sbagliato. Voto 4.' });
      default: return response({ kind: 'calcolo', quote: final, example: 'Un acquisto da 58 euro',
        left: 58, operation: '+', right: 2, unit: 'euro', relation: 'valore', comparison: null });
    }
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b04-mobile@example.test', topic: 'Supplementi' });
    await expect(chat.getByText('Parliamo di tariffe.')).toBeVisible();
    const phone = await browser.newContext({ storageState: await page.context().storageState(), viewport: { width: 320, height: 568 }, hasTouch: true, colorScheme: 'dark' });
    try {
      const tab = await phone.newPage();
      await tab.goto(page.url());
      const mobile = tab.getByRole('region', { name: 'Conversazione di studio' });
      const feedback = mobile.locator('[data-author="tutor"] .tutor-text').last();
      const review = mobile.getByRole('button', { name: 'Rivedi la spiegazione' });
      const dialog = tab.getByRole('dialog', { name: 'Teach Back', exact: true });
      const draft = dialog.getByLabel('La tua spiegazione');
      const submit = dialog.getByRole('button', { name: 'Invia spiegazione' });
      await mobile.getByRole('button', { name: 'Teach Back', exact: true }).tap();
      await dialog.getByRole('radio', { name: 'Allievo' }).tap();
      await draft.fill('È lo standard.');
      await submit.scrollIntoViewIfNeeded();
      await expect(submit).toBeInViewport({ ratio: 1 });
      await submit.tap();
      await expect(feedback).toContainText(/regola[^?]*\?$/i);
      await expect(feedback).not.toContainText(/\d|errore|sbagli/);
      await review.tap();
      await draft.fill(incomplete);
      await submit.tap();
      await expect(feedback).toContainText(/oltre la soglia del contratto.*\?$/s);
      await expect(feedback).not.toContainText(/\d/);
      await review.tap();
      await expect(draft).toHaveAccessibleDescription(/oltre la soglia del contratto/);
      await expect(draft).toBeInViewport({ ratio: 1 });
      await expect(submit).toBeInViewport({ ratio: 1 });
      await draft.fill(final);
      await submit.tap();
      const retry = mobile.getByTestId('tutor-retry-turn');
      await expect(retry).toBeVisible({ timeout: 25_000 });
      await expect(mobile.getByText(/Voto 4/)).toHaveCount(0);
      await reloadConversation(tab);
      await retry.tap();
      await expect(feedback).toContainText(/58 \+ 2 = 60 euro/);
      await expect(feedback).toContainText('**50 euro**');
      await expect(feedback).toContainText(/ipotetico/i);
      await expect(mobile.getByText(final, { exact: true })).toHaveCount(1);
      await tab.setViewportSize({ width: 390, height: 844 });
      await review.tap();
      await expect(draft).toHaveValue(final);
      await expect(draft).toHaveAccessibleDescription(/58 \+ 2 = 60 euro/);
      expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await tab.setViewportSize({ width: 568, height: 320 });
      await draft.press('Tab');
      await tab.keyboard.press('Tab');
      await expect(submit).toBeFocused();
      await expect(submit).toBeInViewport({ ratio: 1 });
      await dialog.getByRole('button', { name: 'Riprendi lo studio' }).tap();
      await expect(dialog).toHaveCount(0);
      expect(requests).toHaveLength(7);
    } finally { await phone.close(); }
  } finally { await provider.close(); }
});

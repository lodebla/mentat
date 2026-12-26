import { expect, test } from './support/audited-test';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const question = 'Di quali attese calcoleresti la media?';
const quote = 'Il massimo è la media più 3 minuti';
const rule = 'Lo scarto vale 3 minuti. ' + quote;
const observed = `${rule}. Nella coda con media 20 ho atteso 26 minuti.`;
const atLimit = `${rule}. In un nuovo turno ho atteso 23 minuti.`;
const example = 'Una coda con media 20 minuti';
const response = (presentation: object) => ({ name: 'explain', args: { conceptId: 'a', intent: 'allievo', presentation } });
const compare = (value: number, reference: string | null) => response({ kind: 'calcolo', quote, example,
  left: 20, operation: '+', right: 3, unit: 'minuti', relation: 'massimo', comparison: { value, reference } });

test('la revisione mostra il caso del collega, non lo invia e non chiude la domanda di studio', async ({ page }) => {
  test.setTimeout(120_000);
  const requests: string[] = [];
  const release = Promise.withResolvers<void>();
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    switch (requests.length) {
      case 1: return { name: 'ask', args: { conceptId: 'a', question, intent: 'Ragionare', presentation: { message: question },
        response: { kind: 'choice', options: ['Di tutte.', 'Solo della più lunga.'] } } };
      case 2: return compare(36, 'ho atteso 36 minuti');
      case 3: return { ...compare(26, 'ho atteso 26 minuti'), hold: release.promise };
      case 4: return compare(23, 'ho atteso 23 minuti');
      case 5: return compare(28, null);
      default: return explainAnswer('Ripartiamo dal gruppo intero.');
    }
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b04@example.test', topic: 'La coda' });
    const source = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    await expect(source).toBeVisible();
    const id = await source.getAttribute('data-entry-id');
    const posts: SendTutorMessageRequest[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) posts.push(request.postDataJSON()); });
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const draft = dialog.getByLabel('La tua spiegazione');
    const submit = dialog.getByRole('button', { name: 'Invia spiegazione' });
    const review = chat.getByRole('button', { name: 'Rivedi la spiegazione' });
    const feedback = chat.locator('[data-author="tutor"] .tutor-text').last();
    await chat.getByRole('button', { name: 'Teach Back', exact: true }).press('Enter');
    await expect(draft).toBeFocused();
    await draft.fill(observed);
    await dialog.getByRole('radio', { name: 'Sceglie il Tutor' }).press('ArrowLeft');
    await expect(dialog.getByRole('radio', { name: 'Allievo' })).toBeChecked();
    await expect(dialog.getByRole('status')).toContainText('caso nuovo');
    await submit.press('Enter');
    await expect.poll(() => requests.length).toBe(3);
    await expect(chat.getByText(/36 minuti/)).toHaveCount(0);
    await expect(chat.getByTestId('tutor-stop')).toBeVisible();
    release.resolve();
    await expect(feedback).toContainText(/20 \+ 3 = 23.*26.*3.*\?$/s);
    await expect(feedback).toContainText(quote);
    const first = await feedback.locator('span').innerText();
    await reloadConversation(page);
    await expect(feedback).toContainText(first);
    await review.press('Enter');
    await expect(draft).toHaveValue(observed);
    await expect(draft).toHaveAccessibleDescription(/20 \+ 3 = 23.*26/);
    await expect(submit).toBeInViewport({ ratio: 1 });
    const desktop = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(draft).toBeFocused();
    await expect(draft).toBeInViewport({ ratio: 1 });
    await page.keyboard.press('Tab');
    await expect(dialog.getByRole('radio', { name: 'Allievo' })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(submit).toBeFocused();
    await expect(submit).toBeInViewport({ ratio: 1 });
    await page.setViewportSize(desktop);
    await dialog.getByLabel('Concetto', { exact: true }).fill('Altro');
    await expect(dialog.getByText(example, { exact: false })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await review.press('Enter');
    await draft.fill(atLimit);
    await expect(dialog.getByText('Sulla versione precedente')).toBeVisible();
    await submit.press('Enter');
    await expect(feedback).toContainText(/20 \+ 3 = 23.*ho atteso 23 minuti/s);
    await expect(feedback).not.toContainText(/26|\?|sbagli/i);
    expect(requests[3]).not.toContain('ho atteso 26');
    expect(requests[3]).not.toContain(example);
    await review.click();
    await dialog.getByRole('radio', { name: 'Sceglie il Tutor' }).check();
    await expect(dialog.getByText('Sulla versione precedente')).toHaveCount(0);
    await draft.fill(rule);
    await submit.click();
    await expect(feedback).toContainText(/20 \+ 3 = 23.*28/s);
    await expect(feedback).toContainText(/ipot|\bse\b|immagin|suppon/i);
    await expect(chat.getByText('Allievo · scelto dal Tutor')).toBeVisible();
    await review.click();
    await expect(dialog.getByRole('radio', { name: 'Sceglie il Tutor' })).toBeChecked();
    await expect(draft).toHaveValue(rule);
    await page.keyboard.press('Escape');
    expect(posts.map(({ text }) => text)).toEqual([observed, atLimit, rule]);
    expect(posts.every((post) => !post.replyToEntryId)).toBe(true);
    await chat.getByRole('button', { name: 'Riprendi la domanda' }).click();
    await expect(source).toBeFocused();
    await source.getByRole('button', { name: 'Di tutte.' }).click();
    await expect(chat.getByText('Ripartiamo dal gruppo intero.', { exact: true })).toBeVisible();
    expect(posts.at(-1)).toMatchObject({ text: 'Di tutte.', replyToEntryId: id });
    expect(requests).toHaveLength(6);
  } finally { release.resolve(); await provider.close(); }
});

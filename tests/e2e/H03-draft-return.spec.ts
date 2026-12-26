import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';

const ask = (question: string) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } });

test('una riformulazione dopo la nuova attività non decide la destinazione della bozza', async ({ page }) => {
  const first = 'Quanti lati ha il quadrato?';
  const second = 'Come cambia il perimetro se raddoppi il lato?';
  const third = 'Quanto misura il suo contorno?';
  const replies = [ask(first), ask(second), { name: 'explain', args: {
    conceptId: 'a', intent: 'Riformulare', presentation: { message: third }, question: third,
  } }];
  const provider = await startProvider((kind) => kind === 'tutor' ? replies.shift() : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'ritorno-h03@example.test', topic: 'Perimetri' });
    const entries = chat.locator('[data-entry-id]');
    const editor = chat.getByLabel('Messaggio al Tutor');
    const destination = chat.getByRole('group', { name: 'Destinazione della bozza' });
    await expect(entries.getByText(first, { exact: true })).toBeVisible();
    await editor.fill('Ha quattro lati.');
    await chat.getByRole('button', { name: 'Metodo di studio' }).click();
    await page.getByRole('button', { name: 'Avvia attività' }).click();
    await expect(destination).toContainText(first);
    const activity = entries.filter({ hasText: second });
    await activity.getByRole('button', { name: 'Riformula', exact: true }).click();
    await activity.getByRole('button', { name: 'più breve' }).click();
    await expect(entries.getByText(third, { exact: true })).toBeVisible();
    await reloadConversation(page);
    await expect(editor).toHaveValue('Ha quattro lati.');
    await editor.press('Enter');
    await expect(destination.getByRole('button', { name: 'Alla precedente' })).toBeFocused();
    await expect(entries.getByText('Ha quattro lati.', { exact: true })).toHaveCount(0);
  } finally { await provider.close(); }
});

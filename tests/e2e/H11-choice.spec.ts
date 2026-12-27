import { reloadConversation } from '../../packages/testing/src/browser';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la scelta resta disponibile dopo il chiarimento, il ricaricamento e il ritorno alla domanda', async ({ page }) => {
  const question = 'Quale copia puoi usare solo se il registro è aggiornato?';
  const options = ['La copia locale.', 'La copia remota.'];
  const message = 'Quale copia puoi leggere solo se il registro è aggiornato?';
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'choice', options } } },
    { name: 'explain', args: { conceptId: 'a', message } },
    explainAnswer('Hai scelto la copia locale.'),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'scelta-h11@example.test', topic: 'Copie di un registro' });
    await page.setViewportSize({ width: 390, height: 844 });
    const pending = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    const entryId = await pending.getAttribute('data-entry-id');
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/simplify');
    await editor.press('Enter');
    await expect(chat.getByText(message, { exact: true })).toBeVisible();
    await reloadConversation(page);
    await chat.getByTestId('tutor-return-back').click();
    await expect(pending).toBeFocused();
    const option = pending.getByRole('button', { name: options[0]!, exact: true });
    await expect(option).toBeInViewport({ ratio: 1 });
    const response = page.waitForRequest((request) => request.url().endsWith('/commands/send_tutor_message'));
    await option.click();
    expect((await response).postDataJSON()).toMatchObject({ text: options[0], replyToEntryId: entryId });
    await expect(chat.getByText('Hai scelto la copia locale.', { exact: true })).toBeVisible();
  } finally { await provider.close(); }
});

import { reloadConversation } from '../../packages/testing/src/browser';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('richiamo privato da tastiera, confronto facoltativo e risposta alla domanda originale', async ({ page }) => {
  const question = 'Quale copia contiene la scrittura più recente?';
  const first = '  La copia locale.\nE se fosse in ritardo?  ';
  const correction = 'Controllo il ritardo sulla replica.';
  const clue = 'La primaria riceve la scrittura prima della replica.';
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, response: { kind: 'free_text' } } },
    explainAnswer(clue),
    explainAnswer('Hai distinto le due copie.'),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'h09-tasti@example.test', topic: 'Replica e ritardo' });
    const input = chat.getByLabel('Messaggio al Tutor');
    const panel = chat.getByTestId('tutor-command');
    const dialog = page.getByRole('dialog', { name: 'Richiamo a memoria' });
    const answer = dialog.getByLabel('Cosa ricordi?', { exact: true });
    const note = dialog.getByLabel('Cosa vuoi correggere o verificare?', { exact: true });
    const commit = dialog.getByRole('button', { name: 'Fissa il tentativo' });
    const reply = chat.getByRole('button', { name: `Rispondi alla domanda: ${question}` });
    const file = chat.getByTestId('tutor-attachments');
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    await input.fill('/shorter');
    await input.press('Enter');
    await expect(chat.getByText(clue, { exact: true })).toBeVisible();
    await expect(reply).toBeVisible();
    await reply.click();
    const original = await reply.evaluate((el) => el.closest('[data-entry-id]')?.getAttribute('data-entry-id'));
    expect(original).toBeTruthy();
    await file.setInputFiles({ name: 'appunti.txt', mimeType: 'text/plain', buffer: Buffer.from('Una fonte separata') });
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/commands/')) writes.push(new URL(request.url()).pathname);
    });

    await test.step('Un comando malformato non viene spedito come testo', async () => {
      await input.fill('/recall bozza\nprivata');
      await expect(panel).toContainText('una riga');
      await expect(chat.getByTestId('tutor-send')).toBeDisabled();
      await input.press('Control+Enter');
      await expect(input).toHaveValue('/recall bozza\nprivata');
      await input.fill('/recall /practice');
      await input.press('Escape');
      await expect(input).toHaveValue(' /practice');
    });

    await test.step('Il menu non anticipa la domanda e la chat è coperta', async () => {
      await input.fill('/rec');
      await input.press('ArrowDown');
      await expect(panel.getByRole('option', { selected: true })).toContainText('/recall');
      await input.press('Enter');
      await input.pressSequentially('repliche');
      await expect(panel).toContainText('repliche');
      await expect(panel).not.toContainText(clue);
      await expect(panel).toContainText('non invia i file');
      await expect(panel).not.toContainText(question);
      await input.press('Enter');
      await expect(answer).toBeFocused();
      await expect(answer).toHaveJSProperty('spellcheck', false);
      await expect(dialog).toContainText('repliche');
      await expect(dialog).not.toContainText(question);
      await expect(dialog).not.toContainText(clue);
      await expect(dialog.getByRole('button', { name: 'Rileggi la chat' })).toHaveCount(0);
      await expect(commit).toBeDisabled();
      await answer.fill('…\u200b');
      await expect(commit).toBeDisabled();
      await answer.fill(first);
      await expect(dialog.getByRole('button', { name: 'Non ricordo', disabled: false })).toHaveCount(0);
      await answer.press('Tab');
      await expect(commit).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(note).toBeFocused();
      await expect(note).toHaveJSProperty('spellcheck', false);
      await expect(note).toHaveValue('');
      await expect(dialog).not.toContainText(question);
    });

    await test.step('La rilettura conserva separati il primo tentativo e la correzione', async () => {
      await note.fill(correction);
      const frozen = dialog.getByTestId('recall-first');
      expect(await frozen.textContent()).toBe(first);
      await dialog.getByRole('button', { name: 'Rileggi la chat' }).click();
      await expect(dialog).not.toBeVisible();
      const back = chat.getByRole('button', { name: 'Torna al confronto' });
      await expect(back).toBeFocused();
      await back.press('Shift+Tab');
      await expect(chat.getByRole('region', { name: 'Messaggi da rileggere' })).toBeFocused();
      await page.keyboard.press('Tab');
      await expect(chat.getByTestId('recall-back')).toBeFocused();
      await expect(chat.locator(`[data-entry-id="${original}"]`)).toContainText(question);
      await expect(chat.getByText(clue, { exact: true })).toBeVisible();
      await expect(reply).toBeDisabled();
      expect(await chat.ariaSnapshot()).toContain(clue);
      await expect(chat.getByRole('textbox', { name: 'Messaggio al Tutor' })).toHaveCount(0);
      await back.press('Enter');
      await expect(dialog).not.toContainText(clue);
      await expect(note).toHaveValue(correction);
      expect(await frozen.textContent()).toBe(first);
      const saved = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(saved).not.toMatch(/copia locale|Controllo il ritardo/);
      await page.keyboard.press('Escape');
      await expect(input).toBeFocused();
      await expect(input).toHaveValue('');
      await expect(chat.getByLabel('Domanda a cui rispondi')).toContainText(question);
      await expect(chat.getByLabel('File da inviare')).toContainText('appunti.txt');
    });

    await file.setInputFiles([]);
    await input.fill('/recall');
    await input.press('Enter');
    await expect(answer).toHaveValue('');
    await answer.fill('Bozza non inviata');
    await reloadConversation(page);
    await expect(reply).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await input.fill('/recall');
    await input.press('Enter');
    await expect(answer).toHaveValue('');
    await page.keyboard.press('Escape');
    expect(writes).toEqual([]);
    await reply.click();
    const sent = page.waitForRequest((request) => request.url().endsWith('/commands/send_tutor_message'));
    await input.fill('Leggo dalla primaria.');
    await input.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ replyToEntryId: original, text: 'Leggo dalla primaria.' });
    await expect(chat.getByText('Hai distinto le due copie.')).toBeVisible();
  } finally { await provider.close(); }
});

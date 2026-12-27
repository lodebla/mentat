import type { Locator } from '@playwright/test';
import type { ContrastExample } from '../../packages/contract/src/index';
import { reloadConversation, tabTo } from '../../packages/testing/src/browser';
import { contrastAnswer } from '../fixtures/contrast';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

const question = 'Perché una scrittura può tardare a comparire sulla replica?';
const replyName = `Rispondi alla domanda: ${question}`;
const ask = {
  name: 'ask',
  args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } },
};
const topic = 'Ritardo della replica';
const contrast = contrastAnswer.args.example;
const noteLabel = 'Quale condizione cambia la conclusione e perché?';

async function expectUnrevealed(dialog: Locator, example: ContrastExample) {
  await expect(dialog).toBeVisible();
  for (const text of [example.situation, example.claim, example.caseA, example.caseB]) {
    await expect(dialog.getByText(text)).toBeVisible();
  }
  await expect(dialog.getByText(/^Caso A\b/)).toBeVisible();
  await expect(dialog.getByText(/^Caso B\b/)).toBeVisible();
  await expect(dialog).not.toContainText(example.rule);
  await expect(dialog).not.toContainText(/Controesempio/i);
}

async function expectRevealed(dialog: Locator, example: ContrastExample) {
  await expect(dialog.getByText(example.rule)).toBeVisible();
  await expect(dialog).toContainText(`Il caso ${example.counterexample} è il controesempio.`);
  await expect(dialog).toContainText(`L’ipotesi vale nel caso ${example.counterexample === 'A' ? 'B' : 'A'}.`);
}

test('H06: /contrast lascia prevedere senza voto sulla domanda scelta da tastiera', async ({ page }) => {
  const later = 'Il primario scrive per primo.';
  const prediction = 'Secondo me conta quale replica riceve per prima';
  const file = 'appunti-h06.txt';
  const turns = [ask, explainAnswer(later), contrastAnswer];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const chat = await openStudy(page, provider, { email: 'h06@example.test', topic });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const original = entries.first();
    const reply = original.getByRole('button', { name: replyName, exact: true });
    const start = chat.getByRole('button', { name: 'Confronta i casi', exact: true });
    const review = chat.getByRole('button', { name: 'Rivedi il confronto', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Confronto fra casi', exact: true });
    const note = dialog.getByRole('textbox', { name: noteLabel, exact: true });
    const show = dialog.getByRole('button', { name: 'Mostra la regola', exact: true });
    const leave = dialog.getByRole('button', { name: 'Torna alla chat', exact: true });
    const back = chat.getByRole('button', { name: 'Torna alla domanda', exact: true });
    await expect(original).toContainText(question);
    await editor.fill('/shorter');
    await editor.press('Enter');
    await expect(entries.last()).toContainText(later);
    await expect(reply).toBeVisible();
    const entryId = await original.getAttribute('data-entry-id');

    const writes: { command: string; body: Record<string, unknown> }[] = [];
    page.on('request', (request) => {
      const command = new URL(request.url()).pathname.match(/\/commands\/([^/]+)$/)?.[1];
      if (request.method() === 'POST' && command) writes.push({ command, body: request.postDataJSON() });
    });

    await test.step('Scelta di /contrast sulla domanda precedente', async () => {
      await tabTo(page, reply);
      await page.keyboard.press('Enter');
      await expect(editor).toBeFocused();
      await chat.getByTestId('tutor-attachments').setInputFiles({ name: file, mimeType: 'text/plain', buffer: Buffer.from('Solo per la chat') });
      await editor.fill('/con');
      const option = chat.getByRole('option', { name: '/contrast confronta due casi', exact: true });
      await expect(option).toBeVisible();
      await editor.press('ArrowDown');
      await expect(option).toHaveAttribute('aria-selected', 'true');
    });

    await test.step('Previsione privata prima di mostrare la regola', async () => {
      await editor.press('Enter');
      await expect(editor).toHaveValue(/^\/contrast\s*$/);
      await editor.press('Enter');
      await expect(entries.last()).toContainText(contrast.situation);
      await expect(entries.last()).toContainText(`Confronto a partire da «${question}»`);
      for (const text of [contrast.caseA, contrast.caseB, contrast.rule]) await expect(chat).not.toContainText(text);
      await expect(chat.getByLabel('File da inviare')).toContainText(file);
      await tabTo(page, start);
      await page.keyboard.press('Enter');
      await expectUnrevealed(dialog, contrast);
      await tabTo(page, note);
      await page.keyboard.insertText(prediction);
      await page.keyboard.press('Enter');
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await expect(start).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(note).toHaveValue(new RegExp(`^${prediction}\\s*$`));
      await expect(show).toBeEnabled();
      await expect(dialog).not.toContainText(contrast.rule);
      await expect(dialog).not.toContainText(/Controesempio/i);
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry']);
      expect(writes[0]?.body).toMatchObject({ choice: 'contrast', entryId });
      expect(writes[0]?.body).not.toHaveProperty('guided');
    });

    await test.step('Regola richiesta e confronto con la previsione', async () => {
      await tabTo(page, show);
      await page.keyboard.press('Enter');
      await expectRevealed(dialog, contrast);
      await expect(dialog.getByText(prediction, { exact: true })).toBeVisible();
    });

    await test.step('Ritorno alla domanda aperta e rilettura dopo ricarica', async () => {
      await tabTo(page, leave);
      await page.keyboard.press('Enter');
      await expect(dialog).not.toBeVisible();
      await expect(review).toBeFocused();
      await tabTo(page, back);
      await page.keyboard.press('Enter');
      await expect(original).toBeFocused();
      await expect(reply).toBeVisible();
      await reloadConversation(page);
      await tabTo(page, review);
      await page.keyboard.press('Enter');
      await expectRevealed(dialog, contrast);
      await expect(note).toHaveCount(0);
      await expect(dialog).not.toContainText(prediction);
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry', 'reveal_example']);
      expect(writes[1]?.body).toMatchObject({ part: 'contrast' });
      for (const { body } of writes) {
        for (const key of ['attachments', 'replyToEntryId', 'note', 'text']) expect(body).not.toHaveProperty(key);
      }
      expect(JSON.stringify(writes)).not.toContain(prediction);
    });
  } finally {
    await provider.close();
  }
});

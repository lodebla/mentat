import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import { workedAnswer } from '../fixtures/worked-example';

test.use({ trace: 'off' });

const question = 'Perché una scrittura può tardare a comparire sulla replica?';
const topic = 'Ritardo della replica';
const plain = 'La replica applica le scritture dopo il primario.';
const { task, variable, worked, completion, independent } = workedAnswer.args.example;
const revealURL = '**/commands/reveal_example';

test('H05: /example propone casi diversi senza inviare gli appunti o valutare la domanda', async ({ page }) => {
  const completionNote = 'dimmelo';
  const independentNote = 'Parto dal ritardo iniziale e sottraggo il tempo trascorso.';
  const releaseRetry = Promise.withResolvers<void>();
  let turns = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++turns === 1) return {
      name: 'ask',
      args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } },
    };
    if (turns === 2) return explainAnswer('Il primario scrive per primo.');
    return turns === 3 ? workedAnswer : explainAnswer(plain);
  });
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const chat = await openStudy(page, provider, { email: 'h05@example.test', topic });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const original = chat.locator('.tutor-entry[data-author="tutor"]').first();
    const reply = original.getByRole('button', { name: `Rispondi alla domanda: ${question}` });
    const back = chat.getByRole('button', { name: 'Torna alla domanda', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Esempio guidato' });
    const returnToChat = dialog.getByRole('button', { name: 'Torna alla chat' });
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const start = chat.getByRole('button', { name: 'Completa il caso', exact: true });
    const resume = chat.getByRole('button', { name: /^Riprendi l[’']esempio$/ });
    const review = chat.getByRole('button', { name: 'Rivedi le soluzioni', exact: true });
    const compare = dialog.getByRole('button', { name: 'Confronta', exact: true });
    const firstNote = dialog.getByLabel('Come concludi?');
    const lastNote = dialog.getByLabel('Come risolvi il caso?');
    await expect(original).toContainText(question);
    await editor.fill('/shorter');
    await editor.press('Enter');
    await expect(entries.last()).toContainText('Il primario scrive per primo.');
    await expect(reply).toBeVisible();
    const originalId = await original.getAttribute('data-entry-id');

    const writes: string[] = [];
    const rephrases: { guided: boolean; example: boolean; original: boolean; topicMatches: boolean; hasReply: boolean }[] = [];
    const reveals: { part: string; id: string; hasNote: boolean }[] = [];
    page.on('request', (request) => {
      const command = new URL(request.url()).pathname.match(/\/commands\/([^/]+)$/)?.[1];
      if (request.method() !== 'POST' || !command) return;
      writes.push(command);
      if (command === 'rephrase_tutor_entry') {
        const body = request.postDataJSON();
        rephrases.push({
          guided: body.guided === true,
          example: body.choice === 'example',
          original: body.entryId === originalId,
          topicMatches: body.topic === topic,
          hasReply: ['text', 'replyToEntryId', 'attachments'].some((key) => key in body),
        });
      }
      if (command === 'reveal_example') {
        const body = request.postDataJSON();
        const raw = request.postData() ?? '';
        reveals.push({
          part: body.part,
          id: body.commandId,
          hasNote: 'text' in body || 'note' in body || raw.includes(completionNote) || raw.includes(independentNote),
        });
      }
    });

    await test.step('Il comando guidato non risponde alla domanda e lascia il file nella chat', async () => {
      await reply.click();
      await chat.getByTestId('tutor-attachments').setInputFiles({
        name: 'appunti.txt', mimeType: 'text/plain', buffer: Buffer.from('Solo per la chat'),
      });
      const invalid = `/example ${topic}\nSeconda riga`;
      await editor.fill(invalid);
      await expect(chat.getByTestId('tutor-command')).toContainText('su una riga');
      await expect(chat.getByTestId('tutor-send')).toBeDisabled();
      await editor.press('Enter');
      await expect(editor).toHaveValue(invalid);
      expect(writes).toEqual([]);

      await editor.fill(`/example ${topic}`);
      await editor.press('Enter');
      const explanation = entries.last().locator('.tutor-text');
      for (const text of [task, worked.step, worked.result]) await expect(explanation).toContainText(text);
      expect(rephrases).toEqual([{ guided: true, example: true, original: true, topicMatches: true, hasReply: false }]);
      await expect(chat.getByLabel('File da inviare')).toContainText('appunti.txt');
      await expect(reply).toBeVisible();
      await expect(back).toBeVisible();
    });

    await test.step('Il secondo caso conserva un appunto locale e rivela il risultato a richiesta', async () => {
      await start.focus();
      await page.keyboard.press('Enter');
      await expect(dialog).toBeVisible();
      expect(await dialog.evaluate((element) => element instanceof HTMLDialogElement && element.open)).toBe(true);
      await expect(dialog.locator('textarea')).toHaveCount(1);
      await expect(dialog).toContainText(variable);
      await expect(dialog.getByText(completion.given, { exact: true })).toBeVisible();
      await expect(dialog.getByText(completion.step, { exact: false })).toBeVisible();
      await expect(dialog).not.toContainText(completion.result);
      await expect(dialog.getByRole('button', { name: 'Mostra il passaggio', exact: true })).toBeEnabled();

      await firstNote.fill(completionNote);
      await firstNote.press('Enter');
      await expect(compare).toBeEnabled();
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await start.click();
      await expect(firstNote).toHaveValue(/^dimmelo\s*$/);
      await returnToChat.click();
      await expect(dialog).not.toBeVisible();
      await expect(start).toBeFocused();
      await start.click();
      await expect(firstNote).toHaveValue(/^dimmelo\s*$/);
      expect(writes).toEqual(['rephrase_tutor_entry']);

      await compare.click();
      await expect(dialog.getByText(completion.result, { exact: false })).toBeVisible();
      await expect(dialog).toContainText(completionNote);
      expect(reveals.map(({ part, hasNote }) => ({ part, hasNote }))).toEqual([{ part: 'completion', hasNote: false }]);
      await returnToChat.click();
      await expect(resume).toBeFocused();
    });

    await test.step('A 320×568 il terzo caso resta nascosto dopo la ricarica e consente di riprovare lo stesso invio', async () => {
      await page.setViewportSize({ width: 320, height: 568 });
      await reloadConversation(page);
      await resume.click();
      await expect(dialog.getByText(completion.result, { exact: false })).toBeVisible();
      await expect(dialog).not.toContainText(completionNote);
      await dialog.getByRole('button', { name: 'Prova con altri dati' }).click();
      await expect(dialog.getByText(independent.given, { exact: true })).toBeVisible();
      await expect(dialog).not.toContainText(independent.step);
      await expect(dialog).not.toContainText(independent.result);
      const show = dialog.getByRole('button', { name: 'Mostra la soluzione', exact: true });
      await expect(show).toBeEnabled();
      await show.scrollIntoViewIfNeeded();
      await expect(show).toBeInViewport({ ratio: 1 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await lastNote.fill(independentNote);
      expect(reveals).toHaveLength(1);
      await page.route(revealURL, (route) => route.abort('failed'), { times: 1 });
      await compare.click();
      const retry = dialog.getByRole('alert').getByRole('button', { name: 'Riprova', exact: true });
      await expect(retry).toBeVisible();
      await expect(retry).toBeFocused();
      await expect(lastNote).toHaveValue(independentNote);
      await expect(dialog).not.toContainText(independent.result);

      await page.route(revealURL, async (route) => {
        await releaseRetry.promise;
        await route.continue();
      }, { times: 1 });
      await retry.dblclick();
      releaseRetry.resolve();
      await expect(dialog.getByText(independent.step, { exact: false })).toBeVisible();
      await expect(dialog.getByText(independent.result, { exact: false })).toBeVisible();
      await expect(dialog).toContainText(independentNote);
      expect(reveals.map(({ part, hasNote }) => ({ part, hasNote }))).toEqual([
        { part: 'completion', hasNote: false },
        { part: 'independent', hasNote: false },
        { part: 'independent', hasNote: false },
      ]);
      expect(Boolean(reveals[1]?.id) && reveals[1]?.id === reveals[2]?.id).toBe(true);
      await returnToChat.click();
      await expect(review).toBeFocused();
    });

    await test.step('La soluzione finale si può rileggere, mentre il menu resta una riformulazione semplice', async () => {
      await page.setViewportSize({ width: 1280, height: 900 });
      await reloadConversation(page);
      await review.click();
      await expect(dialog.getByText(independent.step, { exact: false })).toBeVisible();
      await expect(dialog.getByText(independent.result, { exact: false })).toBeVisible();
      await expect(dialog.locator('textarea')).toHaveCount(0);
      await expect(dialog).not.toContainText(independentNote);
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await expect(review).toBeFocused();
      await back.focus();
      await page.keyboard.press('Enter');
      await expect(original).toBeFocused();
      await expect(reply).toBeVisible();
      await expect(chat.getByTestId('exercise-panel')).toHaveCount(0);

      await original.getByRole('button', { name: 'Riformula', exact: true }).click();
      await original.getByRole('group', { name: 'Forma della riformulazione' }).getByRole('button', { name: 'con un esempio', exact: true }).click();
      await expect(entries.last()).toContainText(plain);
      await expect(entries.last().getByRole('button', { name: 'Completa il caso', exact: true })).toHaveCount(0);
      expect(rephrases[1]).toEqual({ guided: false, example: true, original: true, topicMatches: false, hasReply: false });
      expect(writes).toEqual(['rephrase_tutor_entry', 'reveal_example', 'reveal_example', 'reveal_example', 'rephrase_tutor_entry']);
      expect(turns).toBe(4);
    });
  } finally {
    releaseRetry.resolve();
    await provider.close();
  }
});

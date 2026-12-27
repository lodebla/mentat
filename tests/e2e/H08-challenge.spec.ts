import type { Locator } from '@playwright/test';
import type { ChallengeExample } from '../../packages/contract/src/index';
import { reloadConversation, tabTo } from '../../packages/testing/src/browser';
import { challengeAnswer, challengeSource } from '../fixtures/challenge';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

const challenge: ChallengeExample = challengeAnswer.args.example;
const principle = challengeAnswer.args.prerequisites[0]!;
const hidden = [challenge.solution, challenge.connection, challenge.limit];
const ask = {
  name: 'ask',
  args: { conceptId: 'a', intent: 'Ragionare', question: challengeSource, presentation: { message: challengeSource }, response: { kind: 'free_text' } },
};

async function expectOpenCase(dialog: Locator) {
  await expect(dialog).toBeVisible();
  for (const text of [challenge.situation, challenge.facts, challenge.decision]) await expect(dialog.getByText(text)).toBeVisible();
  for (const text of [...hidden, principle]) await expect(dialog).not.toContainText(text);
}

async function expectResolved(dialog: Locator) {
  for (const text of [challenge.situation, challenge.facts, challenge.decision, ...hidden]) await expect(dialog.getByText(text)).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Mostra una soluzione', exact: true })).toHaveCount(0);
  for (const role of ['slider', 'spinbutton', 'radio'] as const) await expect(dialog.getByRole(role)).toHaveCount(0);
}

test('H08: /challenge da tastiera parte dalla domanda aperta, tiene privato l’appunto e torna alla domanda', async ({ page }) => {
  const later = 'Pensaci con calma, poi rispondi.';
  const closing = 'Bene, torniamo alle consegne.';
  const attempt = 'Non lo annuncerei: mi manca l’attesa di ciascuno.';
  const answer = 'Quella da tredici minuti.';
  const file = 'appunti-h08.txt';
  const turns = [ask, explainAnswer(later), challengeAnswer, explainAnswer(closing)];
  const tutorRequests: string[] = [];
  const provider = await startProvider((kind, request) => {
    if (kind !== 'tutor') return undefined;
    tutorRequests.push(request);
    return turns.shift();
  });
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const chat = await openStudy(page, provider, { email: 'h08@example.test', topic: 'Tempi di consegna' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const original = entries.first();
    const reply = original.getByRole('button', { name: `Rispondi alla domanda: ${challengeSource}`, exact: true });
    const start = chat.getByRole('button', { name: 'Apri la sfida', exact: true });
    const review = chat.getByRole('button', { name: 'Rivedi la sfida', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Sfida senza voto', exact: true });
    const note = dialog.getByRole('textbox', { name: 'Cosa decidi e perché?', exact: true });
    const show = dialog.getByRole('button', { name: 'Mostra una soluzione', exact: true });
    const leave = dialog.getByRole('button', { name: 'Torna alla chat', exact: true });
    const back = chat.getByRole('button', { name: 'Torna alla domanda', exact: true });
    await expect(original).toContainText(challengeSource);
    await editor.fill('Ci devo pensare.');
    await editor.press('Enter');
    await expect(entries.last()).toContainText(later);
    const entryId = await original.getAttribute('data-entry-id');
    const [{ projectId }] = await (await page.request.get('/api/projects')).json() as [{ projectId: string }];

    const writes: { command: string; body: Record<string, unknown> }[] = [];
    page.on('request', (request) => {
      const command = new URL(request.url()).pathname.match(/\/commands\/([^/]+)$/)?.[1];
      if (request.method() === 'POST' && command) writes.push({ command, body: request.postDataJSON() });
    });

    await test.step('Scelta di /challenge sulla domanda iniziale, con avviso senza voto', async () => {
      await tabTo(page, reply);
      await page.keyboard.press('Enter');
      await expect(editor).toBeFocused();
      await chat.getByTestId('tutor-attachments').setInputFiles({ name: file, mimeType: 'text/plain', buffer: Buffer.from('Solo per la chat') });
      await editor.fill('/cha');
      const option = chat.getByRole('option', { name: /^\/challenge\b/ });
      await expect(option).toBeVisible();
      await editor.press('ArrowDown');
      await expect(option).toHaveAttribute('aria-selected', 'true');
      await editor.press('Enter');
      await expect(editor).toHaveValue(/^\/challenge\s*$/);
      await expect(chat.getByTestId('tutor-command')).toContainText('senza voto');
      await editor.press('Enter');
      await expect(entries.last()).toContainText(challenge.situation);
      for (const text of hidden) await expect(chat).not.toContainText(text);
      await expect(chat.getByLabel('File da inviare')).toContainText(file);
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry']);
      expect(writes[0]?.body).toMatchObject({ choice: 'challenge', entryId });
      expect(writes[0]?.body).not.toHaveProperty('guided');
      expect(JSON.stringify(writes[0]?.body)).not.toContain(principle);
    });

    await test.step('Caso nuovo senza soluzione e appunto solo locale', async () => {
      await tabTo(page, start);
      await page.keyboard.press('Enter');
      await expectOpenCase(dialog);
      await tabTo(page, note);
      await page.keyboard.insertText(attempt);
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await expect(start).toBeFocused();
      await page.keyboard.press('Enter');
      await expect(note).toHaveValue(attempt);
      await expectOpenCase(dialog);
      await expect(show).toBeEnabled();
      const snapshot = JSON.stringify(await (await page.request.get(`/api/projects/${projectId}`)).json());
      for (const text of [...hidden, attempt]) expect(snapshot).not.toContain(text);
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry']);
    });

    await test.step('Soluzione richiesta: prima il tentativo, poi scelta, principio e limite', async () => {
      await tabTo(page, show);
      await page.keyboard.press('Enter');
      await expectResolved(dialog);
      await expect(dialog.getByText(attempt, { exact: true })).toBeVisible();
      const shown = (await dialog.textContent())!;
      expect(shown.indexOf(attempt)).toBeLessThan(shown.indexOf(challenge.solution));
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry', 'reveal_example']);
      expect(writes[1]?.body).toMatchObject({ part: 'challenge' });
    });

    await test.step('Ritorno alla domanda, rilettura dopo ricarica e risposta alla domanda iniziale', async () => {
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
      await expectResolved(dialog);
      await expect(note).toHaveCount(0);
      await expect(dialog).not.toContainText(attempt);
      await tabTo(page, leave);
      await page.keyboard.press('Enter');
      await tabTo(page, reply);
      await page.keyboard.press('Enter');
      await expect(editor).toBeFocused();
      await page.keyboard.insertText(answer);
      await page.keyboard.press('Enter');
      await expect(entries.last()).toContainText(closing);
      expect(writes.map(({ command }) => command)).toEqual(['rephrase_tutor_entry', 'reveal_example', 'send_tutor_message']);
      expect(writes[2]?.body).toMatchObject({ text: answer, replyToEntryId: entryId });
      for (const { body } of writes.slice(0, 2)) {
        for (const key of ['attachments', 'replyToEntryId', 'note', 'text']) expect(body).not.toHaveProperty(key);
      }
      expect(JSON.stringify(writes)).not.toContain(attempt);
      expect(tutorRequests).toHaveLength(4);
      for (const request of tutorRequests) expect(request).not.toContain(attempt);
      for (const text of hidden) expect(tutorRequests[3]).not.toContain(text);
    });
  } finally {
    await provider.close();
  }
});

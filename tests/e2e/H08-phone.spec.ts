import type { Locator } from '@playwright/test';
import { challengeAnswer, challengeSource } from '../fixtures/challenge';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

async function expectPhoneFit(dialog: Locator, control: Locator) {
  await control.scrollIntoViewIfNeeded();
  await expect(control).toBeInViewport({ ratio: 1 });
  await expect.poll(() => dialog.evaluate((element) =>
    element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= innerWidth,
  )).toBe(true);
}

test('H08: a 320 px una conferma persa si riprova senza perdere l’appunto e la domanda resta da rispondere', async ({ page }) => {
  const challenge = challengeAnswer.args.example;
  const hidden = [challenge.solution, challenge.connection, challenge.limit];
  const options = ['La consegna da tredici minuti.', 'Nessuna, la media è sotto i dodici.'];
  const attempt = 'Non basta la media.';
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question: challengeSource, presentation: { message: challengeSource }, response: { kind: 'choice', options } } },
    challengeAnswer,
    explainAnswer('Giusto, la media non mostra la consegna più lunga.'),
  ];
  let tutorCalls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return undefined;
    tutorCalls += 1;
    return turns.shift();
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h08-phone@example.test', topic: 'Tempi di consegna' });
    await page.setViewportSize({ width: 320, height: 568 });
    const pending = chat.locator('[data-entry-id]').filter({ has: page.getByText(challengeSource, { exact: true }) });
    await expect(pending).toBeVisible();
    const entryId = await pending.getAttribute('data-entry-id');
    const dialog = page.getByRole('dialog', { name: 'Sfida senza voto', exact: true });
    const note = dialog.getByRole('textbox', { name: 'Cosa decidi e perché?', exact: true });
    const show = dialog.getByRole('button', { name: 'Mostra una soluzione', exact: true });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const writes: string[] = [];
    page.on('request', (request) => {
      const command = new URL(request.url()).pathname.match(/\/commands\/([^/]+)$/)?.[1];
      if (request.method() === 'POST' && command) writes.push(command);
    });

    await test.step('Telefono: sfida su un punto scelto, senza voto', async () => {
      const begin = page.waitForRequest((request) => request.url().endsWith('/commands/rephrase_tutor_entry'));
      await editor.fill('/challenge attese');
      await expect(chat.getByTestId('tutor-command')).toContainText('senza voto');
      await chat.getByTestId('tutor-send').click();
      expect((await begin).postDataJSON()).toMatchObject({ choice: 'challenge', topic: 'attese' });
      await chat.getByRole('button', { name: 'Apri la sfida', exact: true }).click();
      for (const text of [challenge.situation, challenge.facts, challenge.decision]) await expect(dialog.getByText(text)).toBeVisible();
      for (const text of hidden) await expect(dialog).not.toContainText(text);
      await expect(note).toHaveValue('');
      await expectPhoneFit(dialog, show);
      await note.fill(attempt);
    });

    await test.step('Telefono: rete persa, poi conferma persa dopo la consegna', async () => {
      const attempts: string[] = [];
      page.on('request', (request) => {
        if (request.url().endsWith('/commands/reveal_example')) attempts.push(request.postDataJSON().commandId);
      });
      const reveal = '**/commands/reveal_example';
      await page.route(reveal, (route) => route.abort('failed'), { times: 1 });
      await show.click();
      const retry = dialog.getByRole('button', { name: 'Riprova', exact: true });
      await expect(retry).toBeFocused();
      await expect(note).toHaveValue(attempt);
      for (const text of hidden) await expect(dialog).not.toContainText(text);
      const delivery = Promise.withResolvers<number>();
      await page.route(reveal, async (route) => {
        const response = await route.fetch();
        await route.abort('failed');
        delivery.resolve(response.status());
      }, { times: 1 });
      await retry.click();
      expect(await delivery.promise).toBe(200);
      for (const text of hidden) await expect(dialog.getByText(text)).toBeVisible();
      await expect(dialog.getByText(attempt, { exact: true })).toBeVisible();
      expect(attempts).toEqual([expect.any(String), attempts[0]]);
      await expectPhoneFit(dialog, dialog.getByText(challenge.limit));
      await expectPhoneFit(dialog, dialog.getByText('Quale dato ti ha aiutato a decidere?'));
      expect(tutorCalls).toBe(2);
    });

    await test.step('Telefono: la domanda iniziale resta aperta e si risponde', async () => {
      await dialog.getByRole('button', { name: 'Torna alla chat', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(chat.getByRole('button', { name: 'Rivedi la sfida', exact: true })).toBeVisible();
      const back = chat.getByRole('button', { name: 'Torna alla domanda', exact: true });
      await expect(back).toBeInViewport({ ratio: 1 });
      await back.click();
      await expect(pending).toBeFocused();
      await expect(pending.getByRole('button', { name: options[0]!, exact: true })).toBeInViewport({ ratio: 1 });
      const response = page.waitForRequest((request) => request.url().endsWith('/commands/send_tutor_message'));
      await pending.getByRole('button', { name: options[0]!, exact: true }).click();
      expect((await response).postDataJSON()).toMatchObject({ text: options[0], replyToEntryId: entryId });
      await expect(chat.getByText('Giusto, la media non mostra la consegna più lunga.', { exact: true })).toBeVisible();
      expect(writes.filter((command) => command !== 'reveal_example')).toEqual(['rephrase_tutor_entry', 'send_tutor_message']);
      expect(tutorCalls).toBe(3);
    });
  } finally { await provider.close(); }
});

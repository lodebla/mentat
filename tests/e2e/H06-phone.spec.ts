import type { Locator } from '@playwright/test';
import type { ContrastExample } from '../../packages/contract/src/index';
import { contrastAnswer } from '../fixtures/contrast';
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

test('H06: a 320 px la regola si può mostrare senza appunto', async ({ page }) => {
  const question = 'Perché una scrittura può tardare a comparire sulla replica?';
  const contrast = contrastAnswer.args.example;
  const reversed: ContrastExample = { ...contrast, caseA: contrast.caseB, caseB: contrast.caseA, counterexample: 'A' };
  const options = ['La scrittura è in coda.', 'Una replica è sempre aggiornata.'];
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'choice', options } } },
    { ...contrastAnswer, args: { ...contrastAnswer.args, example: reversed } },
    explainAnswer('La coda può ritardare la scrittura.'),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'h06-phone@example.test', topic: 'Ritardo della replica' });
    await page.setViewportSize({ width: 320, height: 568 });
    const dialog = page.getByRole('dialog', { name: 'Confronto fra casi', exact: true });
    const show = dialog.getByRole('button', { name: 'Mostra la regola', exact: true });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const pending = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    const entryId = await pending.getAttribute('data-entry-id');
    await chat.getByLabel('Messaggio al Tutor').fill('/contrast');
    await chat.getByTestId('tutor-send').click();
    await chat.getByRole('button', { name: 'Confronta i casi', exact: true }).click();

    await test.step('Telefono: casi leggibili e regola disponibile con appunto vuoto', async () => {
      for (const text of [reversed.situation, reversed.claim, reversed.caseA, reversed.caseB]) {
        await expect(dialog.getByText(text)).toBeVisible();
      }
      await expect(dialog.getByRole('textbox', { name: 'Quale condizione cambia la conclusione e perché?', exact: true })).toHaveValue('');
      await expect(dialog).not.toContainText(/Controesempio/i);
      await expect(dialog).not.toContainText(reversed.rule);
      await expect(show).toBeEnabled();
      await expectPhoneFit(dialog, show);
    });

    await test.step('Telefono: controesempio A e regola leggibile', async () => {
      await show.click();
      await expect(dialog).toContainText('Il caso A è il controesempio.');
      await expect(dialog).toContainText('L’ipotesi vale nel caso B.');
      await expectPhoneFit(dialog, dialog.getByText(reversed.rule));
    });

    await dialog.getByRole('button', { name: 'Torna alla chat', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(chat.getByRole('button', { name: 'Rivedi il confronto', exact: true })).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Riformula', exact: true })).toHaveCount(1);
    await expect(pending.getByRole('button', { name: 'Riformula', exact: true })).toBeVisible();
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${question}`, exact: true })).toBeVisible();
    const response = page.waitForRequest((request) => request.url().endsWith('/commands/send_tutor_message'));
    await pending.getByRole('button', { name: options[0]!, exact: true }).click();
    expect((await response).postDataJSON()).toMatchObject({ text: options[0], replyToEntryId: entryId });
    await expect(chat.getByText('La coda può ritardare la scrittura.', { exact: true })).toBeVisible();
  } finally { await provider.close(); }
});

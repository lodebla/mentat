import type { Page } from '@playwright/test';
import { contrastAnswer } from '../fixtures/contrast';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

const question = 'Perché una scrittura può tardare a comparire sulla replica?';
const ask = {
  name: 'ask',
  args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } },
};
const recallText = 'La lettura mostra il nuovo valore solo dopo che la replica ha applicato la scrittura.';
const { rule } = contrastAnswer.args.example;

/**
 * Opens /verify on «Alfa» in `tab`, starts from memory and writes a first attempt; returns what the dialog offers next. Each call runs
 * in a tab that has never verified, so no mark of this tab nor an earlier attempt can decide the outcome: only the conversation can.
 */
async function verifyFromMemory(tab: Page) {
  const chat = tab.getByRole('region', { name: 'Conversazione di studio' });
  const input = chat.getByLabel('Messaggio al Tutor');
  const dialog = tab.getByRole('dialog', { name: 'Verifica privata' });
  const writes: string[] = [];
  const record = (request: { method(): string; url(): string }) => {
    if (request.method() === 'POST' && request.url().includes('/commands/')) writes.push(new URL(request.url()).pathname);
  };
  expect(await tab.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith('mentat:verify:')))).toEqual([]);
  tab.on('request', record);
  await input.fill('/verify Alfa');
  await expect(chat.getByTestId('tutor-send')).toBeEnabled();
  await input.press('Enter');
  await dialog.getByRole('radio', { name: 'Ricordarlo' }).check();
  await dialog.getByRole('button', { name: 'Conferma e inizia', exact: true }).click();
  const first = dialog.getByLabel('Il tuo primo tentativo');
  await expect(first).toBeFocused();
  await first.fill(recallText);
  await expect(dialog.getByRole('button', { name: 'Termina e rivedi', exact: true })).toBeVisible();
  return {
    dialog,
    pairCase: dialog.getByRole('button', { name: 'Prova anche un caso', exact: true }),
    async leave() {
      await tab.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(input).toBeFocused();
      tab.off('request', record);
      expect(writes).toEqual([]);
    },
  };
}

test('H06: una scheda /contrast mai rivelata non toglie autonomia alla verifica, la regola mostrata sì', async ({ page }) => {
  const turns = [ask, contrastAnswer];
  let tutorCalls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return undefined;
    tutorCalls++;
    return turns.shift();
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h06-verify@example.test', topic: 'Ritardo della replica' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const reply = chat.getByRole('button', { name: `Rispondi alla domanda: ${question}`, exact: true });
    const start = chat.getByRole('button', { name: 'Confronta i casi', exact: true });
    const review = chat.getByRole('button', { name: 'Rivedi il confronto', exact: true });
    const card = page.getByRole('dialog', { name: 'Confronto fra casi', exact: true });
    await expect(entries.last().getByRole('paragraph')).toContainText(question);

    await test.step('Confronto richiesto sulla domanda libera e lasciato chiuso', async () => {
      await editor.fill('/contrast');
      await editor.press('Enter');
      await expect(entries.last()).toContainText(contrastAnswer.args.example.situation);
      await expect(start).toBeVisible();
      await expect(chat).not.toContainText(rule);
      await expect(card).toHaveCount(0);
    });
    const calls = tutorCalls;

    const during = await page.context().newPage();
    await during.goto(page.url());
    await expect(during.getByRole('button', { name: 'Confronta i casi', exact: true })).toBeVisible();
    const running = await verifyFromMemory(during);
    await expect(running.pairCase).toBeVisible();

    await test.step('Verifica in una scheda nuova: resta possibile «Prova anche un caso»', async () => {
      const tab = await page.context().newPage();
      await tab.goto(page.url());
      await expect(tab.getByRole('button', { name: 'Confronta i casi', exact: true })).toBeVisible();
      const verify = await verifyFromMemory(tab);
      await expect(verify.pairCase).toBeVisible();
      await expect(verify.dialog).not.toContainText('potresti aver già visto');
      await verify.leave();
      await tab.close();
    });

    await test.step('La regola mostrata conta come aiuto ricevuto', async () => {
      await start.click();
      await expect(card).not.toContainText(rule);
      await card.getByRole('button', { name: 'Mostra la regola', exact: true }).click();
      await expect(card.getByText(rule)).toBeVisible();
      await card.getByRole('button', { name: 'Torna alla chat', exact: true }).click();
      await expect(card).toHaveCount(0);
      await expect(review).toBeVisible();
      await expect(running.pairCase).toHaveCount(0);
      await expect(running.dialog.getByLabel('Copia il tuo testo prima di chiudere')).toHaveValue(recallText);
      await running.leave();
      await during.close();

      const tab = await page.context().newPage();
      await tab.goto(page.url());
      await expect(tab.getByRole('button', { name: 'Rivedi il confronto', exact: true })).toBeVisible();
      const verify = await verifyFromMemory(tab);
      await expect(verify.dialog).toContainText('potresti aver già visto');
      await expect(verify.pairCase).toHaveCount(0);
      await verify.leave();
      await tab.close();
    });

    await expect(reply).toBeVisible();
    expect(tutorCalls).toBe(calls);
  } finally {
    await provider.close();
  }
});

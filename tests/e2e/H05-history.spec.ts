import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import { workedAnswer } from '../fixtures/worked-example';

test('la pagina storica rilegge una soluzione già vista in un’altra scheda prima di proporre il caso', async ({ page }) => {
  let turns = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    if (++turns === 1) return explainAnswer('La replica segue il primario.');
    if (turns === 2) return workedAnswer;
    return explainAnswer(`Scrittura numero ${turns - 2}.`);
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h05-storia@example.test', topic: 'Replica' });
    await expect(chat.getByText('La replica segue il primario.')).toBeVisible();
    const input = chat.getByLabel('Messaggio al Tutor');
    await input.fill('/example');
    await input.press('Enter');
    await expect(chat.getByRole('button', { name: 'Completa il caso' })).toBeVisible();
    for (let n = 1; n <= 25; n++) {
      await input.fill(`Scrittura ${n}`);
      await chat.getByRole('button', { name: 'Invia', exact: true }).click();
      await expect(chat.locator('.tutor-entry[data-author="tutor"]').last()).toContainText(`Scrittura numero ${n}.`);
    }
    await reloadConversation(page);
    const previous = { name: 'Mostra messaggi precedenti' };
    const open = { name: 'Apri l’esempio', exact: true };
    await chat.getByRole('button', previous).click();
    const button = chat.getByRole('button', open);
    await expect(button).toBeVisible();
    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', previous).click();
    await other.getByRole('button', open).click();
    const dialog = other.getByRole('dialog', { name: 'Esempio guidato' });
    await dialog.getByRole('button', { name: 'Mostra il passaggio' }).click();
    await dialog.getByRole('button', { name: 'Prova con altri dati' }).click();
    await dialog.getByRole('button', { name: 'Mostra la soluzione' }).click();
    const result = workedAnswer.args.example.independent.result;
    await expect(dialog).toContainText(result);
    await other.close();
    await page.bringToFront();
    const review = page.getByRole('dialog', { name: 'Esempio guidato' });
    await page.route(/\/conversation\?/, (route) => route.abort('failed'), { times: 1 });
    await button.click();
    await expect(chat.getByRole('alert')).toContainText('aggiornare l’esempio');
    await expect(review).toHaveCount(0);
    await button.click();
    await expect(review).toContainText(result);
    await expect(review.getByRole('textbox')).toHaveCount(0);
    await review.getByText('Confronta con il secondo caso').click();
    await expect(review.getByText(workedAnswer.args.example.completion.result)).toBeVisible();
    expect(turns).toBe(27);
  } finally { await provider.close(); }
});

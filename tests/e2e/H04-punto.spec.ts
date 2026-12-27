import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';

const intro = 'Il primario ordina le scritture.';
const question = 'Chi legge il registro?';
const second = 'Chi conferma la scrittura?';
const alpha = 'Lo legge la replica.';
const beta = 'Il primario conferma la scrittura.';

test('la guida riprende la domanda scelta senza la spiegazione, e due aiuti non rendono autonomo il primo', async ({ page }) => {
  const requests: string[] = [];
  const hold = Promise.withResolvers<void>();
  const answers = [
    { name: 'explain', args: { conceptId: 'a', intent: 'Collegare', presentation: { message: `${intro} ${question}` }, question } },
    explainAnswer('Il registro elenca le scritture in ordine.'),
    { name: 'ask', args: { conceptId: 'a', intent: 'Chiedere', presentation: { message: second }, question: second, response: { kind: 'free_text' } } },
    { name: 'explain', args: { conceptId: 'a', intent: 'socratic', presentation: { answer: alpha, reason: 'In questo modo applica le scritture in ordine.' } } },
    { name: 'explain', args: { conceptId: 'b', intent: 'socratic', presentation: { answer: beta, reason: 'È il nodo che riceve la richiesta.' } } },
  ];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    return answers.shift();
  }, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'punto@example.test', topic: 'Replica di un registro' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const send = async (value: string) => {
      await editor.fill(value);
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await editor.press('Enter');
    };
    await expect(chat.getByText(`${intro} ${question}`)).toBeVisible();
    await send('/shorter');
    await expect(chat.getByText('Il registro elenca le scritture in ordine.')).toBeVisible();
    await send('Ho un altro dubbio sulla conferma.');
    await expect(chat.getByText(second)).toBeVisible();
    await chat.getByRole('button', { name: /Rispondi alla domanda: .*Chi legge il registro/ }).click();
    await send('/socratic');
    const guide = page.getByRole('dialog', { name: 'Guida passo passo' });
    await guide.getByText(/Rileggi la domanda/).click();
    await expect(guide.getByText(question, { exact: true })).toBeVisible();
    await expect(guide).not.toContainText(second);
    await expect(guide).not.toContainText(intro);
    await guide.getByRole('textbox').fill('Non so, dimmelo');
    await expect(guide.getByRole('button', { name: 'Continua' })).toHaveCount(0);
    await page.route('**/commands/send_tutor_message', async (route) => {
      await hold.promise;
      await route.continue();
    }, { times: 1 });
    await guide.getByRole('textbox').press('Enter');
    await expect(guide.getByRole('status')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(guide).toHaveCount(0);
    await expect(editor).toBeFocused();
    hold.resolve();
    await expect(chat.getByText(alpha)).toBeVisible();
    expect(tutorRequestContext(requests[3]!)).toEqual({ title: 'Alfa', conceptId: 'a', text: question });
    await reloadConversation(page);
    await chat.getByRole('button', { name: 'Riprendi la domanda' }).click();
    const chosen = chat.locator('[data-entry-id]').filter({ has: page.getByRole('button', { name: /Rispondi alla domanda: .*Chi legge il registro/ }) });
    await expect(chosen).toBeFocused();
    await expect(chosen.getByRole('button', { name: /Rispondi alla domanda/ })).toBeVisible();
    await send('/socratic Beta');
    await guide.getByRole('button', { name: 'Dimmelo' }).click();
    await expect(chat.getByText(beta)).toBeVisible();
    expect(tutorRequestContext(requests[4]!)).toEqual({ title: 'Beta', conceptId: 'b', text: 'Beta' });
    await send('/verify Alfa');
    const verify = page.getByRole('dialog', { name: 'Verifica privata' });
    await verify.getByRole('button', { name: 'Conferma e inizia' }).click();
    await verify.getByLabel('Il tuo primo tentativo').fill('La replica rilegge il registro.');
    await verify.getByRole('button', { name: 'Termina e rivedi' }).click();
    await expect(verify).toContainText('potresti aver già visto');
    await expect(verify.getByRole('radio')).toHaveCount(0);
    expect(requests).toHaveLength(5);
  } finally { hold.resolve(); await provider.close(); }
});

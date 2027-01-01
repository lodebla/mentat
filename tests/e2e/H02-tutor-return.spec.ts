import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';
import { openTab, reloadConversation } from '../../packages/testing/src/browser';

import { workedAnswer } from '../fixtures/worked-example';
const first = 'Perché una riga può mancare nella replica?';
const second = 'Come riconosci una lettura in ritardo?';
const clarification = workedAnswer.args.example.task;
const beta = 'La cache conserva una copia locale.';
const ask = (message: string) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message }, response: { kind: 'free_text' } } });

test('returning from help finds the chosen question, even across a reload, without submitting the draft', async ({ page }) => {
  const answers = [ask(first), explainAnswer('Il primario invia il registro alla replica.'), ask(second), workedAnswer,
    ask('Da dove vuoi riprendere?'),
    explainAnswer('Riparti dal registro delle scritture.'),
    // Only the Tutor's verdict closes a question.
    { name: 'explain', args: { conceptId: 'a', intent: 'Confermare', previousAnswer: 'correct', presentation: { message: 'Esatto, manca ancora quella scrittura.' } } },
    ...[beta, 'Una copia può restare indietro.'].map((message) => ({ name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message } } })),
    ask('Quale nodo accetta le scritture?'),
    { name: 'explain', args: { conceptId: 'a', intent: 'Collegare', presentation: { message: 'Il primario ordina le scritture. Chi legge il registro?' }, question: 'Chi legge il registro?' } },
    explainAnswer('Lo legge la replica.')];
  const receipt = Promise.withResolvers<void>();
  const provider = await startProvider((kind) => kind === 'tutor' ? answers.shift() : undefined, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'h02@example.test', topic: 'Replica e cache' });
    const input = chat.getByLabel('Messaggio al Tutor');
    const tutor = chat.locator('.tutor-entry[data-author="tutor"]');
    const back = chat.getByRole('button', { name: 'Torna alla domanda' });
    const revisit = chat.getByRole('button', { name: 'Rivedi il chiarimento' });
    const close = chat.getByRole('button', { name: 'Chiudi il chiarimento' });
    const original = tutor.first();
    const reply = original.getByRole('button', { name: `Rispondi alla domanda: ${first}` });
    const send = async (text: string) => { await input.fill(text); await input.press('Enter'); };
    await expect(original).toContainText(first);
    await send('/shorter');
    await expect(tutor.last()).toContainText('Il primario invia');
    await expect(reply).toBeVisible();
    await send('Ho un altro dubbio. Come controllo i tempi?');
    await expect(tutor.last()).toContainText(second);
    await reply.click();
    await expect(chat.getByLabel('Domanda a cui rispondi')).toContainText(first);
    const writes: string[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().includes('/commands/')) writes.push(request.url().split('/').at(-1)!);
    });
    await send('/example');
    await expect(tutor.last()).toContainText(clarification);
    await expect(chat.getByRole('button', { name: `Rispondi alla domanda: ${second}` })).toBeVisible();
    await input.fill('Mi manca la scrittura');
    await reloadConversation(page);
    await expect(back).toBeVisible();
    await back.focus();
    await page.keyboard.press('Enter');
    await expect(original).toBeFocused();
    await expect(original).toBeInViewport();
    await expect(input).toHaveValue('Mi manca la scrittura');
    // The draft keeps the question chosen for it, also after a reload.
    await expect(chat.getByLabel('Domanda a cui rispondi')).toContainText(first);
    await reloadConversation(page);
    await expect(revisit).toBeVisible();
    expect(writes).toEqual(['rephrase_tutor_entry']);
    await page.getByRole('button', { name: 'Altre azioni della sessione' }).click();
    await page.getByRole('button', { name: 'Metti in pausa' }).click();
    const closure = page.getByTestId('session-closure');
    await expect(closure.getByRole('heading', { name: 'Sessione su Alfa in pausa' })).toBeVisible();
    await closure.getByRole('button', { name: 'Torna al progetto' }).click();
    await openTab(page, 'Sessioni');
    const resume = page.getByRole('button', { name: 'Riprendi nodo a', exact: true });
    await resume.click();
    await expect(resume).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Replica e cache', exact: true }).click();
    await expect(tutor.last()).toContainText('Da dove vuoi riprendere?');
    await revisit.click();
    await expect(tutor.filter({ hasText: clarification })).toBeFocused();
    // The old explanation is still reachable, but a new request on the resumption question belongs to that question.
    // The draft would otherwise keep the return on the question it answers.
    await chat.getByTestId('tutor-reply-cancel').click();
    await expect(input).toHaveValue('Mi manca la scrittura');
    const resumed = tutor.last();
    await resumed.getByRole('button', { name: 'Riformula', exact: true }).click();
    await resumed.getByRole('button', { name: 'con un esempio' }).click();
    await expect(tutor.last()).toContainText('Riparti dal registro');
    await back.click();
    await expect(tutor.filter({ hasText: 'Da dove vuoi riprendere?' }).first()).toBeFocused();
    await close.click();
    await expect(input).toBeFocused();
    await reloadConversation(page);
    await expect(close).toHaveCount(0);
    await expect(input).toHaveValue('Mi manca la scrittura');
    expect(writes.filter((name) => name === 'send_tutor_message' || name === 'rephrase_tutor_entry')).toEqual(['rephrase_tutor_entry', 'rephrase_tutor_entry']);
    const entryId = (await reply.getAttribute('data-testid'))!.slice('tutor-reply-'.length);
    await reply.click();
    const sent = page.waitForRequest('**/commands/send_tutor_message');
    await input.press('Enter');
    expect((await sent).postDataJSON()).toMatchObject({ text: 'Mi manca la scrittura', replyToEntryId: entryId });
    await expect(reply).toHaveCount(0);
    await expect(tutor.last()).toContainText('Esatto');

    const move = async (name: string) => {
      await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
      await page.getByRole('button', { name: `${name}: disponibile` }).click();
      await page.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    };
    await move('Beta');
    await expect(tutor.last()).toContainText(beta);
    await original.getByRole('button', { name: 'Riformula', exact: true }).click();
    await original.getByRole('button', { name: 'più breve' }).click();
    await expect(tutor.last()).toContainText('Una copia può restare indietro.');
    await chat.getByRole('button', { name: 'Torna al messaggio' }).click();
    await expect(tutor.filter({ hasText: beta }).first()).toBeFocused();
    await move('Alfa');
    await expect(tutor.last()).toContainText('Quale nodo accetta le scritture?');
    await reloadConversation(page);
    await expect(chat.getByTestId('tutor-section-heading')).toHaveText(['Alfa', 'Beta', 'Alfa']);
    await expect(close).toHaveCount(0);
    await expect(revisit).toHaveCount(0);
    await expect(back).toHaveCount(0);

    await send('Ho un dubbio sul registro.');
    const followUp = tutor.filter({ hasText: 'Chi legge il registro?' }).first();
    await expect(followUp).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Rispondi alla domanda: Quale nodo accetta le scritture?' })).toBeVisible();
    await page.route('**/commands/rephrase_tutor_entry', async (route) => {
      const response = await route.fetch();
      await receipt.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await followUp.getByRole('button', { name: 'Riformula', exact: true }).click();
    await followUp.getByRole('button', { name: 'più breve' }).click();
    await expect(tutor.last()).toContainText('Lo legge la replica.');
    await page.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await expect(chat).toHaveCount(0);
    await page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Replica e cache', exact: true }).click();
    await expect(tutor.last()).toContainText('Lo legge la replica.');
    await expect(chat.getByTestId('tutor-command-failed')).toHaveCount(0);
    receipt.resolve();
    await back.click();
    await expect(followUp).toBeFocused();
    await expect(tutor.filter({ hasText: 'Lo legge la replica.' })).toHaveCount(1);
  } finally {
    receipt.resolve();
    await provider.close();
  }
});

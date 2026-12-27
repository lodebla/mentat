import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { contrastAnswer } from '../fixtures/contrast';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

const choiceQuestion = 'Una replica ha ricevuto una scrittura e non l’ha ancora applicata. Che cosa restituisce una lettura locale?';
const choiceOptions = ['Il valore precedente.', 'Il valore appena scritto.'];
const openQuestion = 'Perché una lettura sulla replica può restituire un dato superato?';
const currentQuestion = 'Da dove leggi per vedere subito una scrittura confermata?';
const currentOptions = ['Dal primario.', 'Da una replica qualsiasi.'];
const closing = 'Il primario conferma la scrittura prima delle repliche.';
const ask = (question: string, response: object) => ({ name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response } });

test('H06: /contrast lascia rispondere alla domanda a scelta corrente, anche quando il confronto non arriva', async ({ page }) => {
  const turns = [ask(choiceQuestion, { kind: 'choice', options: choiceOptions }), ask(openQuestion, { kind: 'free_text' }),
    ask(currentQuestion, { kind: 'choice', options: currentOptions }), explainAnswer(closing)];
  const hold = Promise.withResolvers<void>();
  let stopNext = false;
  const contrasts: ('choice' | 'open')[] = [];
  const provider = await startProvider((kind, request) => {
    if (kind !== 'tutor') return undefined;
    const context = tutorRequestContext(request);
    if (!('source' in context)) return turns.shift();
    const source = context.source === openQuestion ? 'open' : 'choice';
    contrasts.push(source);
    if (stopNext) return { ...contrastAnswer, hold: hold.promise };
    return source === 'open' ? contrastAnswer : explainAnswer('Non è un confronto.');
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h06-domande@example.test', topic: 'Letture sulle repliche' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const tutorEntries = chat.locator('.tutor-entry[data-author="tutor"]');
    const retry = chat.getByTestId('tutor-retry-turn');
    const startContrast = chat.getByRole('button', { name: 'Confronta i casi', exact: true });
    const option = (name: string) => chat.getByRole('button', { name, exact: true });
    const replyTo = (question: string) => chat.getByRole('button', { name: `Rispondi alla domanda: ${question}`, exact: true });
    const commands: { command: string; body: Record<string, unknown> }[] = [];
    page.on('request', (request) => {
      const command = new URL(request.url()).pathname.match(/\/commands\/([^/]+)$/)?.[1];
      if (request.method() === 'POST' && command) commands.push({ command, body: request.postDataJSON() });
    });
    const sent = (command: string) => commands.filter((entry) => entry.command === command).map(({ body }) => body);
    async function choose(name: string, entryId: string | null, next: string) {
      const response = page.waitForResponse((candidate) => candidate.url().endsWith('/commands/send_tutor_message') && candidate.request().method() === 'POST');
      await option(name).click();
      const accepted = await response;
      expect(accepted.ok()).toBe(true);
      expect(accepted.request().postDataJSON()).toMatchObject({ text: name, replyToEntryId: entryId });
      await expect(chat.locator('.tutor-entry[data-author="learner"]').last()).toContainText(name);
      await expect(tutorEntries.last()).toContainText(next);
    }

    await test.step('Confronto fallito dopo una domanda a scelta: le opzioni restano inviabili', async () => {
      await expect(tutorEntries).toHaveCount(1);
      await expect(tutorEntries.first()).toContainText(choiceQuestion);
      const choiceId = await tutorEntries.first().getAttribute('data-entry-id');
      await expect(option(choiceOptions[0]!)).toBeEnabled();
      await editor.fill('/contrast');
      await editor.press('Enter');
      await expect(retry).toBeVisible({ timeout: 30_000 });
      expect(sent('rephrase_tutor_entry')).toEqual([expect.objectContaining({ choice: 'contrast', entryId: choiceId })]);
      expect(contrasts.length).toBeGreaterThan(0);
      expect(contrasts.every((source) => source === 'choice')).toBe(true);
      await expect(tutorEntries).toHaveCount(1);
      await expect(startContrast).toHaveCount(0);
      for (const name of choiceOptions) await expect(option(name)).toBeEnabled();
      await reloadConversation(page);
      await expect(retry).toBeVisible();
      await expect(tutorEntries).toHaveCount(1);
      for (const name of choiceOptions) await expect(option(name)).toBeEnabled();
      const attempts = contrasts.length;
      stopNext = true;
      await editor.fill('/contrast');
      await editor.press('Enter');
      await expect.poll(() => contrasts.length).toBe(attempts + 1);
      await chat.getByTestId('tutor-stop').click();
      await expect(chat.getByText('risposta interrotta · fermata da te', { exact: true })).toBeVisible();
      hold.resolve();
      stopNext = false;
      for (const name of choiceOptions) await expect(option(name)).toBeEnabled();
      await reloadConversation(page);
      await choose(choiceOptions[0]!, choiceId, openQuestion);
      await expect(retry).toHaveCount(0);
      await expect(option(choiceOptions[1]!)).toHaveCount(0);
      await expect(replyTo(choiceQuestion)).toHaveCount(0);
      expect(contrasts.every((source) => source === 'choice')).toBe(true);
    });

    await test.step('/contrast su una domanda aperta precedente: la scelta va alla domanda corrente', async () => {
      await editor.fill('Non lo so ancora.');
      await editor.press('Enter');
      await expect(tutorEntries.last()).toContainText(currentQuestion);
      const openEntry = tutorEntries.filter({ hasText: openQuestion }).first();
      const currentEntry = tutorEntries.last();
      const openId = await openEntry.getAttribute('data-entry-id');
      const currentId = await currentEntry.getAttribute('data-entry-id');
      await expect(replyTo(openQuestion)).toBeVisible();
      for (const name of currentOptions) await expect(option(name)).toBeEnabled();

      await replyTo(openQuestion).click();
      await expect(editor).toBeFocused();
      await editor.fill('/contrast');
      await editor.press('Enter');
      await expect(tutorEntries.last()).toContainText(contrastAnswer.args.example.situation);
      await expect(tutorEntries.last()).toContainText(`Confronto a partire da «${openQuestion}»`);
      await expect(startContrast).toBeVisible();
      expect(contrasts.at(-1)).toBe('open');
      expect(sent('rephrase_tutor_entry').at(-1)).toMatchObject({ choice: 'contrast', entryId: openId });

      for (const name of currentOptions) await expect(option(name)).toBeEnabled();
      await reloadConversation(page);
      await expect(startContrast).toBeVisible();
      await expect(replyTo(openQuestion)).toBeVisible();
      for (const name of currentOptions) await expect(option(name)).toBeEnabled();

      await choose(currentOptions[0]!, currentId, closing);
      await expect(option(currentOptions[1]!)).toHaveCount(0);
      await expect(replyTo(currentQuestion)).toHaveCount(0);
      await expect(replyTo(openQuestion)).toBeVisible();
      expect(sent('send_tutor_message').filter((body) => body.replyToEntryId === openId)).toEqual([]);
      expect(turns).toEqual([]);
    });
  } finally {
    hold.resolve();
    await provider.close();
  }
});

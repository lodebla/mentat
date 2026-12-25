import { expect, test } from './support/audited-test';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const question = 'Hai una misura in centimetri. Come la esprimi in metri?';
const feedback = 'Controlla il rapporto con un righello.';

test('dopo Ferma la domanda conserva le opzioni anche alla riapertura, senza ripetere Teach Back', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let calls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    switch (++calls) {
      case 1: return { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question,
        response: { kind: 'choice', options: ['Divido per cento.', 'Moltiplico per cento.'] } } };
      case 2: return { name: 'explain', args: { conceptId: 'a', intent: 'spiega', presentation: { kind: 'solido', quote: 'cento parti uguali', message: feedback } }, hold: release.promise };
      default: return explainAnswer('Cento centimetri corrispondono a un metro.');
    }
  });
  try {
    const chat = await openStudy(page, provider, { email: 'b01-stop@example.test', topic: 'Unità di misura' });
    const original = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    const resume = chat.getByRole('button', { name: 'Riprendi la domanda' });
    const option = original.getByRole('button', { name: 'Divido per cento.' });
    await expect(chat.getByRole('button', { name: 'Divido per cento.' })).toBeVisible();
    const source = await original.getAttribute('data-entry-id');
    const sent: SendTutorMessageRequest[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) sent.push(request.postDataJSON()); });
    await chat.getByRole('button', { name: 'Teach Back', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    await dialog.getByLabel('La tua spiegazione').fill('Per ogni metro conto cento parti uguali.');
    await dialog.getByRole('radio', { name: 'Spiega' }).check();
    await dialog.getByRole('button', { name: 'Invia spiegazione' }).click();
    await expect.poll(() => calls).toBe(2);
    await expect(resume).toHaveCount(0);
    await chat.getByRole('button', { name: 'Ferma', exact: true }).click();
    await expect(chat.getByText('risposta interrotta · fermata da te', { exact: true })).toBeVisible();
    release.resolve();
    await expect(resume).toBeEnabled();
    await expect(option).toBeEnabled();
    await reloadConversation(page);
    await resume.click();
    await expect(original).toBeFocused();
    await expect(original.getByRole('button', { name: 'Moltiplico per cento.' })).toBeEnabled();
    await option.click();
    await expect(chat.getByText('Cento centimetri corrispondono a un metro.', { exact: true })).toHaveCount(1);
    await expect(chat.getByText(feedback)).toHaveCount(0);
    await expect(option).toHaveCount(0);
    await expect(resume).toHaveCount(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ text: 'Divido per cento.', replyToEntryId: source });
    expect(sent[1]?.teachBack).toBeUndefined();
    expect(calls).toBe(3);
  } finally { release.resolve(); await provider.close(); }
});

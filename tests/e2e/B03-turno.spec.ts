import { expect, test } from './support/audited-test';
import { reloadConversation } from '../../packages/testing/src/browser';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test('una proposta senza messaggio supera la domanda del Critico anche se è ancora l’ultima voce visibile', async ({ page }) => {
  const hold = Promise.withResolvers<void>();
  const requests: string[] = [];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    if (requests.length === 1) return explainAnswer('Decidiamo come spedire i pacchi.');
    if (requests.length === 2) return { name: 'explain', hold: hold.promise, args: {
      conceptId: 'decision', intent: 'critico', presentation: { kind: 'criterio' },
    } };
    return { name: 'next', args: { reason: 'objective_met' } };
  }, { secondNode: true });
  const other = await page.context().newPage();
  try {
    const chat = await openStudy(page, provider, { email: 'b03-turno@example.test', topic: 'Spedizioni' });
    await expect(chat.getByText('Decidiamo come spedire i pacchi.')).toBeVisible();
    await other.goto(page.url());
    await reloadConversation(other);
    const message = other.getByLabel('Messaggio al Tutor');
    await expect(message).toBeVisible();
    const editor = chat.getByLabel('Messaggio al Tutor');
    await editor.fill('/feynman Spedisco per posta.');
    await editor.press('Enter');
    const submitted = page.waitForResponse('**/commands/send_tutor_message');
    await page.getByRole('button', { name: 'Invia scelta' }).click();
    const { refs } = await (await submitted).json();
    await expect.poll(() => requests.length).toBe(2);
    const queued = other.waitForResponse('**/commands/send_tutor_message');
    await message.fill('Per me la parte sulle spedizioni è chiara.');
    await message.press('Enter');
    expect((await (await queued).json()).refs.turnId).toBe(refs.turnId);
    hold.resolve();
    await expect.poll(async () => {
      const { conversation } = await (await page.request.get(`/api/projects/${refs.projectId}`)).json();
      return [conversation.status, conversation.turnId !== refs.turnId, conversation.nextStep?.reason, conversation.entries.at(-1)?.teachBack?.move];
    }, { timeout: 20_000 }).toEqual(['idle', true, 'objective_met', 'criterio']);
    await reloadConversation(page);
    await expect(chat.locator('[data-author="tutor"] .tutor-text').last()).toContainText('Qual è la ragione decisiva della tua scelta?');
    await expect(chat.getByRole('button', { name: 'Teach Back', exact: true })).toBeEnabled();
    await expect(chat.getByRole('button', { name: 'Rispondi al Critico' })).toHaveCount(0);
  } finally { hold.resolve(); await other.close(); await provider.close(); }
});

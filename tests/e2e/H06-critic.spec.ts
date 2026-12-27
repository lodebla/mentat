import { newCommandId } from '../../packages/sdk/src/index';
import { reloadConversation } from '../../packages/testing/src/browser';
import { tutorRequestContext } from '../../packages/testing/src/tutor-requests';
import { contrastAnswer } from '../fixtures/contrast';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

const choice = 'Leggo sulla replica.';
const answer = 'Mi serve il valore più recente.';
const critic = (kind: string) => ({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation: { kind } } });

test('H06: dopo il confronto rispondo al Critico, ma non posso inviare una difesa da una chat superata', async ({ page }) => {
  test.setTimeout(110_000);
  const requests: string[] = [];
  const turns = [explainAnswer('Scegli da dove leggere.'), critic('criterio'), contrastAnswer, critic('dato')];
  const provider = await startProvider((kind, body) => {
    if (kind !== 'tutor') return;
    requests.push(body);
    return turns.shift();
  });
  try {
    const chat = await openStudy(page, provider, { email: 'h06-critico@example.test', topic: 'Scelta della replica' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const respond = chat.getByRole('button', { name: 'Rispondi al Critico' });
    const receipt = () => page.waitForResponse((response) => response.url().endsWith('/commands/send_tutor_message'));
    await expect(chat.locator('.tutor-entry[data-author="tutor"]').last()).toContainText('Scegli da dove leggere.');
    await editor.fill(`/feynman ${choice}`);
    await expect(chat.getByTestId('tutor-send')).toBeEnabled();
    await editor.press('Enter');
    await expect(dialog.getByLabel('La tua scelta')).toHaveValue(choice);
    const sent = receipt();
    await dialog.getByRole('button', { name: 'Invia scelta' }).click();
    await expect(respond).toBeVisible();
    const first = await sent;
    const before = (await first.json()).refs.turnId;
    const data = first.request().postDataJSON();
    await editor.fill('/contrast');
    await editor.press('Enter');
    await expect(chat.getByRole('button', { name: 'Confronta i casi', exact: true })).toBeVisible();
    await reloadConversation(page);
    const stale = await page.request.post(first.url(), { data: { ...data, text: answer, commandId: newCommandId(),
      teachBack: { ...data.teachBack, afterTurnId: before, critic: 'answer' } } });
    expect(stale.status()).toBe(409);
    await respond.click();
    await expect(dialog).toContainText(choice);
    await dialog.getByLabel('La tua risposta').fill(answer);
    const accepted = receipt();
    await dialog.getByRole('button', { name: 'Invia risposta' }).click();
    const defense = await accepted;
    expect(defense.ok()).toBe(true);
    const narrowed = chat.locator('[data-author="tutor"]').last();
    await expect(narrowed.getByRole('button', { name: 'Rispondi al Critico' })).toBeVisible();
    await expect(narrowed.locator('.tutor-text')).toContainText(/\?$/u);
    expect(tutorRequestContext(requests.at(-1)!)).toEqual({ conceptId: 'decision', choice, focus: 'criterio', answer });
    const duplicate = await page.request.post(first.url(), { data: { ...defense.request().postDataJSON(), commandId: newCommandId() } });
    expect(duplicate.status()).toBe(409);
    expect(requests).toHaveLength(4);
  } finally { await provider.close(); }
});

import { openOnlyProject, openTab, reloadConversation } from '../../packages/testing/src/browser';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

test('la scheda di pausa aperta altrove segue la stessa chat alla ripresa e non ripropone una domanda risolta', async ({ page }) => {
  const question = 'Che cosa succede alle righe senza corrispondenza?';
  const earlier = 'Prima conversazione sullo stesso nodo.';
  let turns = 0;
  const provider = await startProvider((kind, request) => {
    if (kind !== 'tutor') return;
    turns += 1;
    if (turns === 1 || turns === 3) return { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message: earlier } } };
    if (turns === 2) {
      return { name: 'ask', args: { conceptId: 'a', intent: 'Verificare', question, presentation: { message: question }, response: { kind: 'free_text' } } };
    }
    const answered = /rispostaOra\\?":true/.test(request);
    return { name: 'explain', args: { conceptId: 'a', intent: 'Spiegare', presentation: { message: answered ? 'Hai distinto i due casi.' : 'Confrontiamo i due casi.' }, ...(answered ? { previousAnswer: 'correct' } : {}) } };
  });
  const other = await page.context().newPage();
  try {
    const chat = await openStudy(page, provider, { email: 't07-resume@example.test', topic: 'Due schede' });
    await expect(chat.getByText(earlier, { exact: true })).toBeVisible();
    await openOnlyProject(page);
    await openTab(page, 'Sessioni');
    const earlierId = await page.locator('[data-testid^="learning-session-"]').getAttribute('data-testid');
    await page.getByRole('button', { name: /Nuova chat su .*Alfa/ }).click();
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    await openOnlyProject(other);
    await other.getByRole('button', { name: 'Apri conversazione' }).click();
    const mirror = other.getByRole('region', { name: 'Conversazione di studio' });
    await expect(mirror.getByText(question, { exact: true })).toBeVisible();
    await other.getByRole('button', { name: 'Altre azioni della sessione' }).click();
    await other.getByRole('button', { name: 'Metti in pausa' }).click();
    const card = other.getByTestId('session-closure');
    await expect(card).toContainText(question);
    await page.getByRole('button', { name: 'Torna al progetto' }).click();
    await openTab(page, 'Sessioni');
    // A third activation on the same node is neither a reason to dismiss the card nor the chat to display on return.
    const otherChat = page.getByTestId(earlierId!);
    await otherChat.getByRole('button', { name: /Riprendi nodo/ }).click();
    await expect(otherChat).toHaveAttribute('data-status', 'active');
    await expect(card).toContainText(question);
    await page.locator('[data-testid^="session-resume-node-"]').click();
    await expect(card).toHaveCount(0);
    await expect(mirror.getByText(question, { exact: true })).toBeVisible();
    await expect(mirror.getByText(earlier, { exact: true })).toHaveCount(0);
    await expect(mirror.getByRole('separator')).toHaveCount(1);
    await expect(other.getByText('Sessione in pausa.', { exact: true })).toHaveCount(0);
    const answer = mirror.getByRole('button', { name: `Rispondi alla domanda: ${question}` });
    await answer.click();
    await mirror.getByLabel('Messaggio al Tutor').fill('La LEFT JOIN le conserva, la INNER JOIN no.');
    await mirror.getByRole('button', { name: 'Invia', exact: true }).click();
    await expect(mirror.getByText('Hai distinto i due casi.')).toBeVisible();
    await expect(answer).toHaveCount(0);
    await reloadConversation(other);
    await expect(mirror.getByText(question, { exact: true })).toHaveCount(1);
    await expect(mirror.getByRole('separator')).toHaveCount(1);
    await other.getByRole('button', { name: 'Altre azioni della sessione' }).click();
    await other.getByRole('button', { name: 'Metti in pausa' }).click();
    await expect(card).toContainText('Nessuna domanda è rimasta aperta.');
    await expect(card).not.toContainText(question);
  } finally {
    await other.close();
    await provider.close();
  }
});

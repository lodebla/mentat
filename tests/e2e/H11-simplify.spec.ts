import { reloadConversation, tabTo } from '../../packages/testing/src/browser';
import { expect, test } from './support/audited-test';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test.use({ trace: 'off' });

test('la domanda selezionata e il messaggio scelto nel menu rimandano a originali diversi con lo stesso inizio', async ({ page }) => {
  const common = 'Una copia del registro riceve le modifiche dal server. La lettura mostra il dato aggiornato solo se ';
  const question = `${common}la copia ha ricevuto la modifica. Cosa controlli?`;
  const second = `${common}la copia ha applicato la modifica.`;
  const bad = 'Vedi il dato nuovo se la copia ha ricevuto la modifica.';
  const simpler = 'Vedi il dato nuovo solo se la copia ha ricevuto la modifica. Che cosa verifichi?';
  const other = 'Leggi il dato nuovo solo se la copia ha applicato la modifica.';
  const turns = [
    { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', question, presentation: { message: question }, response: { kind: 'free_text' } } },
    explainAnswer(second),
    ...[bad, simpler, other].map((message) => ({ name: 'explain', args: { conceptId: 'a', message } })),
  ];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    await page.setViewportSize({ width: 1280, height: 900 });
    const chat = await openStudy(page, provider, { email: 'h11-simplify@example.test', topic: 'Registri condivisi' });
    const editor = chat.getByLabel('Messaggio al Tutor');
    const entries = chat.locator('.tutor-entry[data-author="tutor"]');
    const first = entries.filter({ hasText: question });
    const later = entries.filter({ hasText: second });
    const reply = first.getByRole('button', { name: /^Rispondi alla domanda/ });
    await expect(first).toBeVisible();
    await editor.fill('Ci devo pensare.');
    await editor.press('Enter');
    await expect(later).toBeVisible();
    await tabTo(page, reply);
    await page.keyboard.press('Enter');
    await editor.fill('/simplify la copia');
    await editor.press('Escape');
    await expect(editor).toHaveValue('la copia');
    await editor.fill('/si');
    await editor.press('ArrowDown');
    await expect(chat.getByRole('option', { selected: true })).toContainText('/simplify');
    await editor.press('Enter');
    await expect(editor).toHaveValue(/^\/simplify\s*$/);
    await expect(chat.getByTestId('tutor-command')).toContainText('Nessun voto');
    await editor.fill('/simplify la copia');
    await editor.press('Enter');
    await expect(entries.last()).toContainText(simpler);
    await expect(entries.last()).toContainText('Le condizioni e il risultato sono gli stessi?');
    await expect(chat).not.toContainText(bad);
    await expect(reply).toBeVisible();
    const original = entries.last().getByRole('button', { name: 'Vai all’originale' });
    await tabTo(page, original);
    await page.keyboard.press('Enter');
    await expect(first).toBeFocused();
    await editor.fill('Ho una domanda sul ritardo.');
    await later.getByRole('button', { name: 'Riformula', exact: true }).focus();
    await page.keyboard.press('Enter');
    const choose = later.getByRole('button', { name: 'più semplice', exact: true });
    await tabTo(page, choose);
    await page.keyboard.press('Enter');
    await expect(entries.last()).toContainText(other);
    await expect(entries.last()).toContainText('Le condizioni e il risultato sono gli stessi?');
    await expect(editor).toHaveValue('Ho una domanda sul ritardo.');
    await original.click();
    await expect(later).toBeFocused();
    await reloadConversation(page);
    await expect(entries.last()).toContainText(other);
    await original.click();
    await expect(later).toBeFocused();
    await expect(reply).toBeVisible();
    await chat.getByTestId('tutor-return-back').click();
    await expect(first).toBeFocused();
    await chat.getByTestId('tutor-return-review').click();
    await expect(entries.last()).toBeFocused();
  } finally { await provider.close(); }
});

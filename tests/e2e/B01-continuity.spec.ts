import { expect, test } from './support/audited-test';
import type { SendTutorMessageRequest } from '../../packages/contract/src/index';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

const question = 'Hai appena scritto un dato. Da dove lo leggi?';
const draft = 'Se mi serve il valore appena scritto leggo dal primario.';

test('la scelta resta utilizzabile dopo un guasto e la bozza resta copiabile se cambia nodo', async ({ page }) => {
  let calls = 0;
  const provider = await startProvider((kind) => {
    if (kind !== 'tutor') return;
    switch (++calls) {
      case 1: return { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question,
        response: { kind: 'choice', options: ['Dal primario.', 'Da una copia.'] } } };
      case 2: case 3: case 4: return explainAnswer('Ruolo non ammesso.');
      case 5: return explainAnswer('Sul primario la scrittura è confermata.');
      default: return { name: 'explain', args: { conceptId: 'b', intent: 'Spiegare', presentation: { message: 'Ora passiamo ai tempi di risposta.' } } };
    }
  }, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'b01-continuity@example.test', topic: 'Letture dopo una scrittura' });
    const original = chat.locator('[data-entry-id]').filter({ has: page.getByText(question, { exact: true }) });
    await expect(original).toBeVisible();
    const source = await original.getAttribute('data-entry-id');
    const open = chat.getByRole('button', { name: 'Teach Back', exact: true });
    const dialog = page.getByRole('dialog', { name: 'Teach Back', exact: true });
    const explanation = dialog.getByLabel('La tua spiegazione');
    const submit = dialog.getByRole('button', { name: 'Invia spiegazione' });
    const concept = dialog.getByLabel('Concetto', { exact: true });
    const sent: SendTutorMessageRequest[] = [];
    page.on('request', (request) => { if (request.url().endsWith('/commands/send_tutor_message')) sent.push(request.postDataJSON()); });
    await open.click();
    await explanation.fill('Scelgo la copia più vicina.');
    await dialog.getByRole('radio', { name: 'Critico' }).check();
    await expect(dialog.getByLabel('La tua scelta')).toHaveValue('');
    await dialog.getByLabel('La tua scelta').fill('Scelgo la copia più vicina.');
    await dialog.getByRole('button', { name: 'Invia scelta' }).click();
    await expect(chat.getByTestId('tutor-retry-turn')).toBeVisible();
    await chat.getByRole('button', { name: 'Riprendi la domanda' }).click();
    await expect(original).toBeFocused();
    await expect(original.getByRole('button', { name: 'Da una copia.' })).toBeEnabled();
    await original.getByRole('button', { name: 'Dal primario.' }).click();
    await expect(chat.getByText('Sul primario la scrittura è confermata.', { exact: true })).toBeVisible();
    expect(sent[1]).toMatchObject({ text: 'Dal primario.', replyToEntryId: source });
    expect(sent[1]?.teachBack).toBeUndefined();
    await expect(chat.getByTestId('tutor-retry-turn')).toHaveCount(0);
    await expect(original.getByRole('button', { name: 'Da una copia.' })).toHaveCount(0);

    const other = await page.context().newPage();
    await other.goto(page.url());
    await other.getByRole('button', { name: 'Roadmap', exact: true }).click();
    await other.getByRole('button', { name: 'Beta: disponibile' }).click();
    await open.click();
    await expect(concept).toHaveAttribute('placeholder', 'Alfa');
    await explanation.fill(draft);
    await expect(submit).toBeEnabled();
    await other.getByRole('region', { name: /^Dettaglio del nodo / }).getByRole('button', { name: 'Studia questo nodo' }).click();
    await expect(other.getByText('Ora passiamo ai tempi di risposta.', { exact: true })).toBeVisible();
    await expect(page.getByTestId('tutor-section-heading')).toHaveText(['Alfa', 'Beta']);
    await expect(dialog.getByRole('alert')).toContainText('La chat è cambiata');
    await expect(submit).toBeDisabled();
    await expect(explanation).toHaveValue(draft);
    await expect(explanation).not.toBeEditable();
    await expect(concept).toHaveAttribute('placeholder', 'Alfa');
    await page.bringToFront();
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: new URL(page.url()).origin });
    await explanation.selectText();
    await page.keyboard.press('Control+c');
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(draft);
    await dialog.getByRole('button', { name: 'Riprendi lo studio' }).click();
    await open.click();
    await expect(concept).toHaveAttribute('placeholder', 'Beta');
    await expect(explanation).toHaveValue('');
    expect(sent).toHaveLength(2);
    expect(calls).toBe(6);
    await other.close();
  } finally { await provider.close(); }
});

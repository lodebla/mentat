import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

const question = 'Quale condizione controlleresti per prima?';
const openQuestion = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };

test('un comando diverso o una spiegazione vuota non cancellano il richiamo', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? openQuestion : undefined, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'v06-comandi@example.test', topic: 'Comandi di Vim' });
    await expect(chat.getByRole('paragraph').filter({ hasText: question })).toBeVisible();
    const input = chat.getByLabel('Messaggio al Tutor');
    const dialog = page.getByRole('dialog', { name: 'Verifica privata' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const status = dialog.getByRole('status');
    const results = dialog.getByRole('definition');
    const blank = 'Non osservato';
    const review = async (concept: string, explanation: string) => {
      await input.fill(`/verify ${concept}`);
      await expect(chat.getByTestId('tutor-send')).toBeEnabled();
      await input.press('Enter');
      await button('Conferma e inizia').press('Enter');
      await dialog.getByLabel('Il tuo primo tentativo').fill('In Vim, `p` incolla dopo il cursore; `P` incolla prima.');
      await button('Spiega il perché').click();
      await dialog.getByLabel('La tua risposta').fill(explanation);
      await button('Termina e rivedi').click();
      await dialog.getByText('Risposte precedenti', { exact: true }).click();
      await dialog.getByRole('group', { name: /scritto a memoria/ }).getByRole('radio', { name: 'Sì' }).check();
    };
    await review('Alfa', '?! …');
    await expect(results).toHaveText([blank, 'Riuscito', blank, blank, blank]);
    await expect(status).toContainText('L’ultima risposta');
    await expect(status).toContainText('In «Risposte precedenti»');
    await expect(status).not.toContainText(/\/5|nuova domanda del Tutor/);
    const recall = dialog.getByRole('group', { name: /scritto a memoria/ });
    await recall.getByRole('radio', { name: 'No', exact: true }).check();
    await expect(status).toContainText(/Non misurato.*L’ultima risposta non contiene un testo.*Prossima prova: Ricordare/);
    await recall.getByRole('radio', { name: 'Non so' }).check();
    await expect(status).toContainText(/L’ultima risposta non contiene un testo.*In «Risposte precedenti»/);
    await button('Torna alla chat').click();
    await review('Beta', 'In Vim, `P` incolla dopo il cursore; `p` incolla prima.');
    await dialog.getByRole('group', { name: /dettaglio che distingue/ }).getByRole('radio', { name: 'No', exact: true }).check();
    await expect(results).toHaveText([blank, 'Riuscito', 'Da consolidare', blank, blank]);
    await expect(status).not.toContainText('Confermato da te');
  } finally { await provider.close(); }
});

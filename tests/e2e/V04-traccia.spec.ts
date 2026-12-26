import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';

const question = 'Quale condizione controlleresti per prima?';
const openQuestion = { name: 'ask', args: { conceptId: 'a', intent: 'Ragionare', presentation: { message: question }, question, response: { kind: 'free_text' } } };
const decision = 'Con metà risorse scarto il metodo che richiede due server.';

test('una scelta guidata non dimostra autonomia e uno zero richiede un no esplicito', async ({ page }) => {
  const provider = await startProvider((kind) => kind === 'tutor' ? openQuestion : undefined, { secondNode: true });
  try {
    const chat = await openStudy(page, provider, { email: 'v04-traccia@example.test', topic: 'Due passaggi in ordine' });
    await expect(chat.getByText(question, { exact: true })).toBeVisible();
    const dialog = page.getByRole('dialog', { name: 'Verifica privata' });
    const button = (name: string) => dialog.getByRole('button', { name, exact: true });
    const radio = (name: string) => dialog.getByRole('radio', { name, exact: true });
    const result = dialog.getByRole('status');
    const input = chat.getByLabel('Messaggio al Tutor');
    const start = async (name: string) => {
      await input.fill(`/verify ${name}`);
      await input.press('Enter');
      await radio('Riconoscerlo').check();
      await button('Conferma e inizia').click();
      await radio('Leggere prima di firmare o dopo.').check();
    };
    await start('Alfa');
    await button('Termina e rivedi').click();
    await expect(result).toContainText('Non misurato');
    await expect(result).not.toContainText('0/5');
    await radio('No').check();
    await expect(result).toContainText('Provvisorio · 0/5');
    await radio('Sì').check();
    await expect(result).toContainText('Provvisorio · 1/5');
    await radio('Non so').check();
    await expect(result).toContainText('Non misurato');
    await button('Torna alla chat').click();
    await start('Alfa');
    await button('Termina e rivedi').click();
    await expect(result).toContainText('potresti aver già visto');
    await expect(dialog.getByRole('radio')).toHaveCount(0);
    await button('Torna alla chat').click();
    await start('Beta');
    await button('Ricostruisci un passaggio').click();
    const answer = dialog.getByLabel('La tua risposta');
    await answer.fill('Prima verifico i tempi, poi decido.');
    await button('Spiega il perché').click();
    await answer.fill('Lo stesso numero di copie non garantisce lo stesso tempo.');
    await button('Applica il concetto').click();
    await answer.fill(decision);
    await button('Termina e rivedi').click();
    await radio('Sì').check();
    await expect(result).toContainText('Provvisorio · 3/5');
    await expect(result).toContainText('con una traccia');
    await expect(result).toContainText('senza aiuti');
    await expect(radio('Sì')).toHaveCount(1);
    await expect(dialog.getByRole('group', { name: /La traccia ti ha aiutato ad applicare la regola/ }).getByRole('radio', { name: 'Sì' })).toBeChecked();
    await expect(dialog.getByRole('group', { name: /Era un caso nuovo/ })).toHaveCount(0);
    await radio('No').check();
    await expect(result).toContainText('non conferma che la traccia ti abbia aiutato');
    await expect(result).not.toContainText(/\d\/5/);
    await expect(dialog.getByRole('region', { name: 'Rapporto su Alfa' })).toHaveCount(0);
    await button('Torna alla chat').click();
    await input.fill('/verify Congestione della rete');
    await input.press('Enter');
    await dialog.getByLabel(/Precisa il contesto/).fill('Copie di sicurezza in parallelo');
    await button('Usa questo contesto').click();
    await radio('Usarlo in un caso').check();
    await button('Conferma e inizia').click();
    await expect(dialog).toContainText('dieci in parallelo');
    await dialog.getByLabel('Il tuo primo tentativo').fill('Prevedo una coda. Mi smentirebbe un tempo di attesa nullo.');
    await button('Termina e rivedi').click();
    await radio('Sì').check();
    await expect(result).toContainText(/previsione.*dato che potrebbe smentirla/);
    await expect(result).not.toContainText(/\d\/5/);
  } finally { await provider.close(); }
});


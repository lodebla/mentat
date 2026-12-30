import { test, expect } from './support/audited-test';
import { studyEvidence } from './support/study-evidence';
import { artifactAnswer, openStudy, startProvider } from './support/fixtb-study';

test('la libreria si crea su scelta esplicita, si filtra anche su telefono e non cancella la chat', async ({ page }, info) => {
  test.setTimeout(155_000);
  const shot = studyEvidence(page, info);
  const provider = await startProvider(() => artifactAnswer('Due modi di replicare una scrittura.', {
    type: 'compare', alternatives: ['Sincrona', 'Asincrona'], criteria: ['Conferma', 'Rischio di perdita'],
    cells: [['Dopo la replica', 'Subito'], ['Minore', 'Maggiore']],
  }));
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const chat = await openStudy(page, provider, { email: 'library@example.test', topic: 'Replica dei dati' });
    const save = chat.getByRole('button', { name: 'Salva in libreria' });
    const library = chat.getByRole('button', { name: 'Libreria', exact: true });
    await expect(save).toBeVisible();
    await library.click();
    const shelf = page.getByRole('dialog', { name: 'Libreria privata' });
    await expect(shelf.getByText('La libreria è vuota.', { exact: false })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(library).toBeFocused();
    await save.click();
    const dialog = page.getByRole('dialog', { name: 'Salva in libreria' });
    const submit = dialog.getByRole('button', { name: 'Salva', exact: true });
    await dialog.getByLabel('Titolo').fill('Priorità: replica sincrona o asincrona');
    await expect(submit).toBeDisabled();
    await dialog.getByRole('checkbox').check();
    await dialog.getByLabel('Lingua').fill('non valida');
    await expect(submit).toBeDisabled();
    await dialog.getByLabel('Lingua').fill('it');
    await shot('consenso');
    await submit.click();
    await expect(dialog.getByRole('status')).toContainText('Salvato');
    await dialog.getByRole('button', { name: 'Chiudi' }).click();
    await expect(save).toBeFocused();
    await library.click();
    const heading = shelf.getByRole('heading', { name: 'Priorità: replica sincrona o asincrona' });
    await expect(heading).toBeVisible();
    await shelf.getByRole('searchbox').fill('diagramma');
    await expect(heading).toHaveCount(0);
    await expect(shelf.getByText(/Nessun artefatto/)).toBeVisible();
    await shelf.getByRole('button', { name: 'Azzera filtri' }).click();
    await expect(shelf.getByRole('searchbox')).toBeFocused();
    await shelf.getByRole('searchbox').fill('DATI  priorita   confronto');
    await shelf.getByRole('combobox', { name: 'Lingua' }).selectOption('it');
    await expect(heading).toBeVisible();
    await expect(shelf.getByText('Replica dei dati (questo progetto)')).toBeVisible();
    await expect(shelf.getByText(/Versione 1/)).toBeVisible();
    await shelf.getByRole('searchbox').fill('REPLICA');
    await expect(heading).toBeVisible();
    await shelf.getByText('Dettagli', { exact: true }).click();
    await expect(shelf.getByText('Replica dei dati (questo progetto)')).toBeVisible();
    await shot('scheda');
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await shelf.evaluate((d) => d.scrollWidth <= d.clientWidth + 1)).toBe(true);
    await shelf.getByText('Dettagli', { exact: true }).click();
    await shelf.getByRole('button', { name: 'Rimuovi dalla libreria…' }).click();
    const remove = shelf.getByRole('button', { name: 'Rimuovi', exact: true });
    await remove.scrollIntoViewIfNeeded();
    await expect(remove).toBeVisible();
    expect(await shelf.evaluate((d) => d.scrollWidth <= d.clientWidth + 1)).toBe(true);
    await shot('rimozione-telefono');
    await shelf.getByRole('button', { name: 'Annulla' }).click();
    await expect(heading).toBeVisible();
    await shelf.getByRole('button', { name: 'Rimuovi dalla libreria…' }).click();
    await remove.click();
    await expect(shelf.getByText('La libreria è vuota.', { exact: false })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(chat.getByText('Dopo la replica', { exact: true })).toBeVisible();
    await expect(save).toBeVisible();
    await shot('origine-telefono');
  } finally { await provider.close(); }
});

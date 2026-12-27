import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { test, expect } from './support/audited-test';
import { studyEvidence } from './support/study-evidence';
import { explainAnswer, openStudy, startProvider } from './support/fixtb-study';

test('dalla verifica della fotografia all’adozione, con materiali indipendenti dalla pubblicazione', async ({ page }, info) => {
  test.setTimeout(155_000);
  const shot = studyEvidence(page, info);
  const provider = await startProvider(() => explainAnswer('La dispersione confronta i valori con la media.'));
  const button = (name: string) => page.getByRole('button', { name, exact: true });
  const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  try {
    await page.setViewportSize({ width: 1360, height: 900 });
    const topic = 'Misurare la variabilità';
    await openStudy(page, provider, { email: 'catalog@example.test', topic });
    const id = /#project-([\da-f-]{36})/i.exec(page.url())![1];
    const inserted = await page.request.post(`/api/projects/${id}/commands/update_notebook`, {
      data: { commandId: newCommandId(), change: { action: 'import', input: {
        kind: 'text', title: 'Raccolta troppo lunga', text: 'a'.repeat(80_001),
      } } },
    });
    expect(inserted.ok()).toBe(true);
    await page.getByRole('link', { name: 'Percorsi condivisi', exact: true }).click();
    await button('Pubblica un percorso').click();
    await page.getByRole('combobox', { name: /Progetto di partenza/ }).selectOption({ label: topic });
    await page.getByRole('textbox', { name: /^Titolo/ }).fill('Leggere i dati');
    await page.getByRole('textbox', { name: /^Firma pubblica/ }).fill('Laboratorio di statistica');
    await page.getByRole('textbox', { name: /^Presentazione/ }).fill('Confronta due serie con la stessa media e diversa dispersione.');
    await page.getByLabel(/Testo della guida/).fill('Metti a confronto le serie 3, 3 e 1, 5.');
    await button('Aggiungi un’esercitazione').click();
    await page.getByLabel(/Concetto dell’esercitazione/).selectOption({ label: 'Alfa' });
    await page.getByLabel(/^Domanda/).fill('Quale serie è più dispersa?');
    await page.getByLabel(/^Soluzione e commento/).fill('La seconda: entrambi i valori distano due dalla media.');
    const external = 'https://esempio.test/dispense/statistica?lingua=it#esempio-2';
    await button('Aggiungi una risorsa').click();
    await page.getByLabel(/^Titolo della risorsa/).fill('Esempi guidati');
    await page.getByLabel(/^Indirizzo/).fill(external);
    await page.getByLabel(/^Perché è utile/).fill('Confronto di due serie con la stessa media.');
    const large = page.getByLabel(/Raccolta troppo lunga/);
    await large.check();
    await button('Prepara l’anteprima').click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('La fonte «Raccolta troppo lunga» supera 80.000');
    await shot('limite');
    await large.uncheck();
    await button('Prepara l’anteprima').click();
    await expect(page.getByRole('heading', { name: 'Controlla l’anteprima' })).toBeVisible();
    await expect(page.getByText(external, { exact: true })).toBeVisible();
    await expect(page.getByText('Concetti collegati: Alfa', { exact: true })).toBeVisible();
    const submit = button('Invia per l’approvazione');
    await expect(submit).toBeDisabled();
    await page.getByLabel(/Ho i diritti/).check();
    await expect(submit).toBeDisabled();
    await page.getByLabel(/Concedo a chi adotta/).check();
    await fits();
    await shot('anteprima');
    await submit.click();
    await button('Esamina la proposta').click();
    await expect(page.getByText('Metti a confronto le serie 3, 3 e 1, 5.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Leggere i dati', exact: true })).toHaveCount(1);
    await expect(page.getByText(external, { exact: true })).toBeVisible();
    await expect(page.getByText('Concetti collegati: Alfa', { exact: true })).toBeVisible();
    const decline = button('Rifiuta…');
    await decline.press('Enter');
    await expect(page.getByLabel('Motivazione per l’autore')).toBeFocused();
    await button('Annulla').press('Enter');
    await expect(decline).toBeFocused();
    await button('Approva e pubblica').click();
    await expect(button('Leggere i dati')).toBeVisible();
    await page.getByRole('searchbox').fill('nessuna corrispondenza');
    await expect(button('Leggere i dati')).toHaveCount(0);
    await page.getByRole('searchbox').fill('statistica');
    await expect(button('Leggere i dati')).toBeVisible();
    await shot('catalogo');
    await page.setViewportSize({ width: 390, height: 844 });
    await fits();
    await button('Leggere i dati').click();
    await page.getByLabel('Nome del tuo progetto').fill('La mia statistica');
    await page.getByLabel('Mostrami le nuove edizioni in Percorsi condivisi').check();
    const label = await page.getByRole('link', { name: 'Esempi guidati' }).boundingBox();
    const address = await page.getByText(external, { exact: true }).boundingBox();
    expect(address!.y).toBeGreaterThanOrEqual(label!.y + label!.height);
    await fits();
    await shot('adozione-mobile');
    // Commit on the real server, then lose only the response to the browser. Closing and reloading
    // must not turn a retry into the command for another personal project.
    let committed = '';
    let edition = '';
    await page.route('**/api/marketplace/adopt', async route => {
      edition = route.request().postDataJSON().releaseId;
      const response = await route.fetch();
      committed = (await response.json()).projectId;
      await route.abort('failed');
    }, { times: 1 });
    await button('Crea il mio progetto').click();
    await expect(button('Riprendi l’adozione')).toBeVisible();
    expect(committed).toBeTruthy();
    await button('Torna ai percorsi').click();
    await page.reload();
    await button('Leggere i dati').click();
    await expect(page.getByLabel('Nome del tuo progetto')).toHaveValue('La mia statistica');
    await expect(page.getByLabel('Mostrami le nuove edizioni in Percorsi condivisi')).toBeChecked();
    await button('Riprendi l’adozione').scrollIntoViewIfNeeded();
    await shot('ripresa-mobile');
    await button('Riprendi l’adozione').click();
    await expect(page).toHaveURL(new RegExp(`#project-${committed}:studio`));
    await expect(page.getByText('La mia statistica', { exact: true }).filter({ visible: true })).toBeVisible();
    await expect(button('Salta, scelgo io')).toBeVisible();
    await expect(page.getByText('Da quale nodo vuoi partire?')).toBeVisible();
    await fits();
    await shot('progetto-mobile');
    await page.goto('/marketplace');
    await expect(button('Smetti di seguire')).toBeVisible();
    await button('Materiali').click();
    await expect(page.getByRole('heading', { name: 'La mia statistica', exact: true })).toBeVisible();
    await expect(page.getByText('Quale serie è più dispersa?')).toBeVisible();
    const explanation = page.getByText('La seconda: entrambi i valori distano due dalla media.');
    await expect(explanation).toBeHidden();
    await page.getByText('Soluzione e commento', { exact: true }).click();
    await expect(explanation).toBeVisible();
    await fits();
    await shot('materiali-mobile');
    await button('Torna ai percorsi').click();
    await button('Pubblica un percorso').click();
    await expect(page.getByRole('option', { name: /La mia statistica · copia adottata/ })).toBeDisabled();
    await button('Annulla').click();
    // Keep an edition in another language visible after withdrawing the only Italian one.
    const cookie = (await page.context().cookies()).map((entry) => `${entry.name}=${entry.value}`).join('; ');
    const client = new MentatClient({ baseUrl: new URL(page.url()).origin, fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('cookie', cookie);
      return fetch(input, { ...init, headers });
    } });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Statistics',
      goal: { expectedKnowledge: 'Data', expectedCapabilities: 'Compare' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    provider.performanceId.current = newCommandId();
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0,
      performances: [{ id: provider.performanceId.current, statement: 'Risultato' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const selection = { projectId, roadmapVersion: (await client.getProject(projectId)).roadmap!.version,
      title: 'Statistics', summary: 'Comparing series', byline: 'Lab', language: 'en', guide: '', sources: [], artifacts: [], links: [], exercises: [] };
    const { digest } = await client.previewPath(selection);
    const another = await client.publishPath({ commandId: newCommandId(), selection, digest, rightsConfirmed: true, allowPersonalCopies: true });
    await client.decidePath({ action: 'approve', releaseId: another.releaseId });
    await page.reload();
    await page.getByRole('combobox', { name: 'Lingua' }).selectOption('it');
    await expect(button('Statistics')).toHaveCount(0);
    await button('Leggere i dati').click();
    // The list has a button with the same name, and the open detail takes the focus.
    await expect(page.getByRole('heading', { name: 'Leggere i dati', exact: true })).toBeFocused();
    const withdraw = button('Ritira dal catalogo');
    await withdraw.press('Enter');
    await expect(button('Conferma il ritiro')).toBeFocused();
    await button('Annulla').press('Enter');
    await expect(withdraw).toBeFocused();
    // The operator withdraws in another view while the reader still sees the previous detail.
    const removed = await page.request.post('/api/marketplace/decide', { data: { releaseId: edition, action: 'withdraw' } });
    expect(removed.ok()).toBe(true);
    await button('Crea il mio progetto').click();
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Questa edizione non è più disponibile');
    await expect(button('Crea il mio progetto')).toHaveCount(0);
    await expect(button('Leggere i dati')).toHaveCount(0);
    await expect(button('Materiali')).toHaveCount(1);
    await page.getByRole('main').getByRole('alert').scrollIntoViewIfNeeded();
    await shot('ritiro-mobile');
    await expect(button('Statistics')).toBeVisible();
    await button('Materiali').click();
    await expect(page.getByText('Quale serie è più dispersa?')).toBeVisible();
  } finally { await provider.close(); }
});

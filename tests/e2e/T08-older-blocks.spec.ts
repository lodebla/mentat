import { expect, test } from './support/audited-test';
import { openOnlyProject, reloadConversation } from '../../packages/testing/src/browser';
import { artifactAnswer, countStreamFacts, explainAnswer, factCount, openStudy, startProvider } from './support/fixtb-study';

test('una pagina precedente in ritardo rispetta il passo già salvato e la previsione confermata altrove', async ({ page }) => {
  test.setTimeout(150_000);
  const result = 'Il lettore vede ancora il valore precedente.';
  const answers = [
    artifactAnswer('Segui la scrittura.', { type: 'steps', steps: [
      { text: 'Il primario scrive il nuovo valore.' }, { text: 'La replica riceve il log.' }, { text: 'La replica applica la modifica.' },
    ] }),
    artifactAnswer('Prima di applicare il log.', { type: 'predict', question: 'Quale valore legge la replica?',
      options: ['Il nuovo', 'Il precedente'], reveal: { text: result } }),
  ];
  const provider = await startProvider(() => answers.shift() ?? explainAnswer('Ricevuto.'));
  const other = await page.context().newPage();
  const release = Promise.withResolvers<void>();
  const displays = Promise.withResolvers<void>();
  try {
    const chat = await openStudy(page, provider, { email: 't08-history@example.test', topic: 'Scritture e repliche' });
    const steps = chat.getByRole('figure', { name: 'Spiegazione a passi' });
    await expect(steps).toContainText('Passo 1 di 3');
    for (let i = 0; i <= 25; i++) {
      const entries = chat.locator('.tutor-entry');
      const before = await entries.count();
      await chat.getByTestId('tutor-message').fill(i ? `Nota ${i}` : 'Proponi una previsione.');
      await chat.getByTestId('tutor-send').click();
      await expect(entries).toHaveCount(before + 2);
    }
    await reloadConversation(page);
    const previous = 'Mostra messaggi precedenti';
    await expect(steps).toHaveCount(0);
    await chat.getByRole('button', { name: previous }).click();
    await expect(steps).toContainText('Passo 1 di 3');
    await countStreamFacts(other);
    await openOnlyProject(other);
    await other.getByRole('button', { name: 'Apri conversazione' }).click();
    const reader = other.getByRole('region', { name: 'Conversazione di studio' });
    // A later display receipt must not hide a change missed while the older page was in flight.
    await other.route('**/commands/record_artifact_interaction', async (route) => {
      if (route.request().postDataJSON().kind === 'displayed') await displays.promise;
      await route.continue();
    });
    const captured = Promise.withResolvers<void>();
    await other.route(/\/conversation\?/, async (route) => {
      const response = await route.fetch();
      captured.resolve();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await reader.getByRole('button', { name: previous }).click();
    await captured.promise;
    const before = await factCount(other, 'conversation_updated');
    await steps.getByRole('button', { name: 'Avanti' }).click();
    await expect.poll(() => factCount(other, 'conversation_updated')).toBeGreaterThan(before);
    release.resolve();
    await expect(reader.getByRole('radio', { name: 'Il nuovo' })).toBeVisible();
    await expect(reader.getByText(result)).toHaveCount(0);
    await expect(reader.getByRole('figure', { name: 'Spiegazione a passi' })).toContainText('Passo 2 di 3');
    displays.resolve();
    await reader.getByRole('radio', { name: 'Il nuovo' }).check();
    await chat.getByRole('radio', { name: 'Il precedente' }).check();
    await chat.getByRole('button', { name: 'Conferma la previsione' }).click();
    await expect(chat.getByText(result, { exact: true })).toBeVisible();
    await expect(reader.getByRole('region', { name: 'Risultato' })).toContainText(result);
    const choice = reader.getByRole('radio', { name: 'Il precedente' });
    await expect(choice).toBeChecked();
    await expect(choice).toBeDisabled();
    await expect(reader.getByRole('button', { name: 'Conferma la previsione' })).toHaveCount(0);
    await reader.getByRole('figure', { name: 'Spiegazione a passi' }).getByRole('button', { name: 'Avanti' }).click();
    await expect(steps).toContainText('Passo 3 di 3');
    await reloadConversation(other);
    await reader.getByRole('button', { name: previous }).click();
    await expect(reader.getByText('Passo 3 di 3')).toBeVisible();
    await expect(choice).toBeChecked();
    await expect(choice).toBeDisabled();
  } finally {
    release.resolve();
    displays.resolve();
    await other.close();
    await provider.close();
  }
});

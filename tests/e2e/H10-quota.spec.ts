import { teach } from '../fixtures/adaptive';
import { expect, test } from './support/audited-test';
import { openStudy, startProvider } from './support/fixtb-study';
import { seedPassBeforeClock, studyProject } from './support/h10-project';

test.use({ trace: 'off' });

test('H10: un messaggio da un’altra scheda non perde le modifiche a quota esaurita', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const turns = [teach('Scegli una strada alternativa.'), { ...teach('Controlla la mappa.'), hold: release.promise }];
  const provider = await startProvider((kind) => kind === 'tutor' ? turns.shift() : undefined);
  try {
    const chat = await openStudy(page, provider, { email: 'h10-bozza@example.test', topic: 'Spedizioni' });
    const ready = chat.getByRole('paragraph').filter({ hasText: 'Scegli una strada alternativa.' });
    await expect(ready).toBeVisible();
    const { projectId, url } = await studyProject(page);
    await page.goto('about:blank');
    for (const id of ['a1', 'a2', 'a3']) await seedPassBeforeClock(projectId, id, 2);
    await page.goto(url);
    await expect(ready).toBeVisible();
    const input = chat.getByLabel('Messaggio al Tutor');
    await input.fill('/project');
    await input.press('Enter');
    const dialog = page.getByRole('dialog', { name: 'Compito finale' });
    await dialog.getByRole('button', { name: /Risultato/ }).click();
    await dialog.getByLabel('Conserva in questa scheda').check();
    await dialog.getByRole('button', { name: 'Inizia il compito' }).click();
    const product = dialog.getByLabel('Elaborato', { exact: true });
    await product.fill('Consegna rinviata.');
    await page.evaluate(() => {
      for (let size = 4 * 1024 * 1024; size >= 32; size /= 2) {
        try { sessionStorage.setItem(`fill-${size}`, 'x'.repeat(size)); }
        catch (error) { if (!(error instanceof DOMException && error.name === 'QuotaExceededError')) throw error; }
      }
    });
    const revision = 'Consegna in via del Ponte. '.repeat(12);
    await product.fill(revision);
    await expect(dialog.getByRole('alert')).toContainText('Modifiche non salvate');
    const final = revision + 'Verificare il civico.';
    await product.fill(final);
    const other = await page.context().newPage();
    await other.goto(url);
    await expect(other.getByRole('paragraph').filter({ hasText: 'Scegli una strada alternativa.' })).toBeVisible();
    const message = other.getByLabel('Messaggio al Tutor');
    await message.fill('Come scelgo la strada?');
    await message.press('Enter');
    await expect(page.getByTestId('tutor-stop')).toBeAttached();
    release.resolve();
    await expect(page.locator('p').filter({ hasText: 'Controlla la mappa.' })).toBeAttached();
    await expect(product).toHaveValue(final);
    await expect(dialog.getByRole('alert')).toContainText('Modifiche non salvate');
    await page.evaluate(() => sessionStorage.removeItem('fill-4194304'));
    await dialog.getByRole('button', { name: 'Riprova a salvare' }).click();
    expect(await page.evaluate(() => JSON.stringify(sessionStorage))).toContain(final);
  } finally { release.resolve(); await provider.close(); }
});

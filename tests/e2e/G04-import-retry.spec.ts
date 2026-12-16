import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('a failed repository import offers a retry without creating a source', async ({ page }) => {
  const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!token) throw new Error('The e2e harness did not provide a bootstrap token.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(token);
  await page.getByLabel('Email').fill('g04-admin@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('Repository non disponibile');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('La struttura');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
  await page.getByTestId('create-project').click();
  await openTab(page, 'Repository');
  const repository = page.getByRole('region', { name: 'Repository Git per Repository non disponibile' });
  await expect(repository).toBeVisible();
  await repository.getByLabel('URL HTTPS del repository').fill('https://127.0.0.1/repository.git');
  await repository.getByRole('button', { name: 'Importa repository' }).click();
  await expect(repository.getByRole('button', { name: 'Riprova' })).toBeVisible();
  await expect(repository.getByRole('status')).toBeVisible();
  await page.reload();
  await expect(repository.getByRole('button', { name: 'Riprova' })).toBeVisible();
});

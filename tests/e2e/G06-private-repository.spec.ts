import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('private repository connection shows provider disclosure and a dedicated token field', async ({ page }) => {
  const token = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!token) throw new Error('The e2e harness did not provide a bootstrap token.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(token);
  await page.getByLabel('Email').fill('g06-admin@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('Repository privato');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('La struttura');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
  await page.getByTestId('create-project').click();
  await openTab(page, 'Repository');
  const repository = page.getByRole('region', { name: 'Repository Git per Repository privato' });
  await expect(repository).toBeVisible();
  await repository.getByLabel('Repository privato').check();
  await expect(repository.getByText(/Il contenuto verrà inviato a:/)).toBeVisible();
  await expect(repository.getByLabel('Token Git personale')).toHaveAttribute('type', 'password');
  await expect(repository.getByText(/sola lettura/)).toBeVisible();
  await expect(repository.getByRole('link', { name: 'GitHub' })).toBeVisible();
  await expect(repository.getByRole('link', { name: 'GitLab' })).toBeVisible();
  await expect(repository.getByRole('link', { name: 'Forgejo/Gitea' })).toBeVisible();
});

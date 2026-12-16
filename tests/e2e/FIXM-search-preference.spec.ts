import { expect, test } from './support/audited-test';

test('a new preference after an unconfirmed save is sent as a new command', async ({ page }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('admin-fixm@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r06-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const status = await page.evaluate(async () => {
    const response = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-fixm@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
    await fetch('/api/auth/logout', { method: 'POST' });
    const login = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-fixm@example.test', password: 'a-learner-r06-password' }) });
    return [response.status, login.status];
  });
  expect(status).toEqual([201, 200]);
  await page.goto('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  await page.getByLabel('Argomento').fill('SQL');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Capire le join');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Scrivere query');
  await page.getByTestId('create-project').click();
  const checkbox = page.getByRole('checkbox', { name: 'Escludi dalla ricerca dagli altri progetti' });
  await expect(checkbox).toBeVisible({ timeout: 25_000 });
  await expect(checkbox).toBeEnabled();
  let failReads = true;
  await page.route('**/api/projects/*', async (route) => {
    if (failReads && route.request().method() === 'GET') await route.fulfill({ status: 503, body: 'unavailable' });
    else await route.fallback();
  });
  await checkbox.click();
  // The command commits and its fact reaches the page, but the follow-up read fails.
  await expect(page.getByText('Preferenza non confermata. Riprova.')).toBeVisible();
  await expect(checkbox).toBeChecked();
  await expect(checkbox).toBeEnabled();
  failReads = false;
  await checkbox.click();
  await expect(page.getByText('Preferenza salvata.')).toBeVisible();
  await expect(checkbox).not.toBeChecked();
  await page.reload();
  await expect(checkbox).not.toBeChecked();
});

import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('a learner saves the cross-project search preference', async ({ page }) => {
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code) throw new Error('Bootstrap token unavailable');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('admin-r06@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('an-admin-r06-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByRole('heading', { name: 'Inizia un progetto' })).toBeVisible();
  const status = await page.evaluate(async () => {
    const response = await fetch('/api/admin/accounts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'learner-r06@example.test', password: 'a-learner-r06-password', birthYear: 1990, isTest: true }) });
    await fetch('/api/auth/logout', { method: 'POST' });
    const login = await fetch('/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'learner-r06@example.test', password: 'a-learner-r06-password' }) });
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
  const information = page.getByRole('region', { name: 'Informazioni sulla roadmap per SQL' });
  await expect(information.getByText('Proposta di partenza: non ancora disponibile.')).toBeVisible();
  await expect(information.getByText('Modifiche della roadmap in attesa: nessuna.')).toBeVisible();
  // I03: history and current mastery live in the personal reading; the information box no longer declares them unavailable.
  await expect(information.getByText(/Progresso storico e padronanza corrente/)).toHaveCount(0);
  await openTab(page, 'Progressi');
  await expect(page.getByRole('region', { name: 'Lettura personale per SQL' })).toBeVisible();
  await openTab(page, 'Roadmap');
  await expect(information.getByText('Memoria e piano di ripasso: non ancora disponibili.')).toBeVisible();
  await checkbox.click();
  await expect(checkbox).toBeChecked();
  await page.reload();
  await expect(checkbox).toBeChecked();
});

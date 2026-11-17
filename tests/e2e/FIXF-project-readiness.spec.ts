import { expect, test } from '@playwright/test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

let environment: TestEnvironment;
let code: string;
test.beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  code = await createBootstrapCode(environment);
});
test.afterAll(async () => {
  await environment?.close();
});

test('performance editing waits for project readiness and announces preparation', async ({ page }) => {
  await page.goto(`${environment.baseUrl}/bootstrap`);
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('readiness@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-readiness-test-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL(`${environment.baseUrl}/`);
  await page.getByTestId('telemetry-choice-submit').click();
  await page.getByLabel('Argomento').fill('Progetto non ancora pronto');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Conoscere il percorso');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Applicare le conoscenze');
  await page.getByTestId('create-project').click();
  const editor = page.getByRole('region', { name: 'Prestazioni target per Progetto non ancora pronto' });
  await expect(editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true })).toBeDisabled();
  await expect(editor.getByRole('button', { name: 'Conferma prestazioni' })).toBeDisabled();
  await expect(editor.getByLabel('Esperienza iniziale (facoltativa)')).toBeDisabled();
  await expect(editor.getByRole('status')).toContainText('preparazione');
  await environment.startWorker();
  await editor.getByRole('button', { name: 'Aggiungi prestazione', exact: true }).click();
  await editor.getByLabel('Prestazione 1').fill('Spiegare il percorso');
  const confirmation = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('/commands/confirm_performances'));
  await editor.getByRole('button', { name: 'Conferma prestazioni' }).click();
  expect((await confirmation).status()).toBe(200);
  await expect(page.getByRole('button', { name: 'Genera roadmap' })).toBeEnabled();
});

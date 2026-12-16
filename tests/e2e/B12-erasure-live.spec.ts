import { execFileSync } from 'node:child_process';
import { expect, test } from './support/audited-test';
import { openTab } from '../../packages/testing/src/browser';

test('an open dashboard removes a session erased by the operator', async ({ page }) => {
  test.setTimeout(120_000);
  const code = process.env.MENTAT_E2E_BOOTSTRAP_TOKEN;
  if (!code || !process.env.DATABASE_URL) throw new Error('Missing browser test environment.');
  await page.goto('/bootstrap');
  await page.getByLabel('Codice monouso').fill(code);
  await page.getByLabel('Email').fill('erase-live@example.test');
  await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
  await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-erasure-password');
  await page.getByTestId('bootstrap-submit').click();
  await page.waitForURL('/');
  await page.getByTestId('telemetry-choice-submit').click();
  await expect(page.getByTestId('create-project')).toBeVisible();
  const { promise: scriptsReady, resolve: releaseScripts } = Promise.withResolvers<void>();
  await page.route('**/_next/static/**/*.js*', async (route) => {
    await scriptsReady;
    await route.continue();
  });
  try {
    // `commit` returns before the server-rendered form has arrived; the held scripts keep it unhydrated, so waiting
    // longer cannot see an enabled form. The bound covers a slow server render.
    await page.goto('/', { waitUntil: 'commit' });
    await expect(page.getByTestId('create-project')).toBeDisabled({ timeout: 30_000 });
    await expect(page.getByLabel('Argomento')).toBeDisabled();
  } finally {
    releaseScripts();
  }
  await expect(page.getByTestId('create-project')).toBeEnabled({ timeout: 30_000 });
  await page.unrouteAll({ behavior: 'wait' });
  await page.getByLabel('Argomento').fill('Cancellazione in diretta');
  await page.getByLabel('Cosa ti aspetti di sapere?').fill('Come cancellare una sessione.');
  await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Riconoscere la cancellazione.');
  const response = page.waitForResponse((item) => new URL(item.url()).pathname === '/api/projects' && item.request().method() === 'POST');
  await page.getByTestId('create-project').click();
  const receipt = await (await response).json() as { projectId: string };
  await expect(page.getByTestId(`project-workspace-${receipt.projectId}`)).toContainText('In preparazione', { timeout: 60_000 });
  await openTab(page, 'Sessioni');
  await page.getByLabel('ID del nodo per Cancellazione in diretta').fill('private-node');
  await page.getByTestId(`activate-node-${receipt.projectId}`).click();
  const session = page.locator('[data-testid^="learning-session-"]');
  await expect(session).toContainText('private-node');
  const testId = await session.getAttribute('data-testid');
  if (!testId) throw new Error('Missing session ID.');
  const output = execFileSync('pnpm', ['exec', 'tsx', 'apps/cli/src/index.ts', 'erase', '--session', testId.slice('learning-session-'.length)], { encoding: 'utf8' });
  expect(output.trim()).toBe('Session erased.');
  await expect(session).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByText('Nessuna sessione didattica attiva.')).toBeVisible();
});

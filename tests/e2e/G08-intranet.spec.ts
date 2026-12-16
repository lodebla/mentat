import { expect, test } from './support/audited-test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openTab } from '../../packages/testing/src/browser';

let environment: TestEnvironment;
let previousHosts: string | undefined;

test.beforeAll(async () => {
  previousHosts = process.env.MENTAT_GIT_INTERNAL_HOSTS;
  process.env.MENTAT_GIT_INTERNAL_HOSTS = 'forge.example.test';
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
});

test.afterAll(async () => {
  await environment?.close();
  if (previousHosts === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
  else process.env.MENTAT_GIT_INTERNAL_HOSTS = previousHosts;
});

test('shows the provider disclosure before importing an unauthenticated intranet repository', async ({ browser }) => {
  const context = await browser.newContext({ baseURL: environment.baseUrl ?? undefined });
  try {
    const page = await context.newPage();
    await page.goto('/bootstrap');
    await page.getByLabel('Codice monouso').fill(await createBootstrapCode(environment));
    await page.getByLabel('Email').fill('g08-browser@example.test');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL('/');
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('Repository intranet');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('La struttura');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByTestId('create-project').click();
    await openTab(page, 'Repository');
    const repository = page.getByRole('region', { name: 'Repository Git per Repository intranet' });
    await repository.getByLabel('URL HTTPS del repository').fill('https://forge.example.test/repository.git');
    await expect(repository.getByText('Il contenuto verrà inviato a:', { exact: false })).toBeVisible();
  } finally {
    await context.close();
  }
});

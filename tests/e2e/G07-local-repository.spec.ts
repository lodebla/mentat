import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openTab } from '../../packages/testing/src/browser';

test.describe('committed local repository', () => {
  let root: string;
  let environment: TestEnvironment;
  let code: string;
  let endpointCredentialId: string;
  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g07-browser-'));
    const repository = join(root, 'learner', 'repo');
    mkdirSync(repository, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Learner');
    git('config', 'user.email', 'learner@example.test');
    writeFileSync(join(repository, 'README.md'), 'committed\n');
    git('add', '.');
    git('commit', '-m', 'initial');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    code = await createBootstrapCode(environment);
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], 'http://127.0.0.1:1/v1\n');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint')?.credentialId;
    if (!endpoint) throw new Error('Missing test provider endpoint.');
    endpointCredentialId = endpoint;
  });
  test.afterAll(async () => {
    await environment?.close();
    delete process.env.MENTAT_REPOSITORY_ROOT;
    if (root) rmSync(root, { recursive: true, force: true });
  });
  test('the learner selects a private local repository and imports its committed branch', async ({ page }) => {
    await page.goto(`${environment.baseUrl}/bootstrap`);
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('local-browser@example.test');
    await page.getByLabel('Nome utente (opzionale)').fill('learner');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL(`${environment.baseUrl}/`);
    await page.getByTestId('telemetry-choice-submit').click();
    const configured = await page.request.post(`${environment.baseUrl}/api/models/configurations`, { data: {
      role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local',
      model: 'local-test-model', endpointCredentialId, apiKeyCredentialId: null, parameters: {},
    } });
    expect(configured.status()).toBe(201);
    await page.getByLabel('Argomento').fill('Repository locale');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Struttura del repository');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByRole('button', { name: 'Crea progetto' }).click();
    await openTab(page, 'Repository');
    const repository = page.getByRole('region', { name: 'Repository Git per Repository locale' });
    await page.getByLabel('Repository privato').check();
    await page.getByLabel('Token Git personale').fill('unused-token-1234');
    await environment.stopWorkersGracefully();
    await page.getByRole('button', { name: 'Cartella locale' }).click();
    await expect(page.getByText(/Il contenuto verrà inviato a: openai-compatible \(Tutor\)/)).toBeVisible();
    await expect(repository.getByLabel('Repository locale', { exact: true })).toBeDisabled();
    await expect(page.getByText('Caricamento delle cartelle locali…')).toBeVisible();
    await environment.startWorker();
    await expect(page.getByText(/modifiche non salvate in un commit/)).toBeVisible();
    await repository.getByLabel('Repository locale', { exact: true }).selectOption('repo');
    await page.getByRole('button', { name: 'Importa cartella locale' }).click();
    await expect(page.getByText('refs/heads/main')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText('Credenziale Git da ricollegare.')).toHaveCount(0);
  });
});

test.describe('unconfigured local repository root', () => {
  let environment: TestEnvironment;
  let code: string;
  test.beforeAll(async () => {
    delete process.env.MENTAT_REPOSITORY_ROOT;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    code = await createBootstrapCode(environment);
  });
  test.afterAll(async () => {
    await environment?.close();
  });
  test('does not offer local folders when no root is configured', async ({ page }) => {
    await page.goto(`${environment.baseUrl}/bootstrap`);
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('no-root@example.test');
    await page.getByLabel('Nome utente (opzionale)').fill('learner');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL(`${environment.baseUrl}/`);
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('Senza cartelle');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Git');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByRole('button', { name: 'Crea progetto' }).click();
    await openTab(page, 'Repository');
    await expect(page.getByRole('heading', { name: 'Repository Git' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Cartella locale' })).toHaveCount(0);
  });
});

test.describe('detached local repository', () => {
  let root: string;
  let environment: TestEnvironment;
  let code: string;
  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g07-detached-'));
    const repository = join(root, 'learner', 'detached');
    mkdirSync(repository, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Learner');
    git('config', 'user.email', 'learner@example.test');
    writeFileSync(join(repository, 'README.md'), 'committed\n');
    git('add', '.');
    git('commit', '-m', 'initial');
    git('checkout', '--detach');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    code = await createBootstrapCode(environment);
  });
  test.afterAll(async () => {
    await environment?.close();
    delete process.env.MENTAT_REPOSITORY_ROOT;
    if (root) rmSync(root, { recursive: true, force: true });
  });
  test('a detached local HEAD is shown as a commit and requires a branch for an update', async ({ page }) => {
    await page.goto(`${environment.baseUrl}/bootstrap`);
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('detached-browser@example.test');
    await page.getByLabel('Nome utente (opzionale)').fill('learner');
    await page.getByLabel('Anno di nascita (raccogliamo solo l’anno)').fill('1990');
    await page.getByLabel('Password (almeno 12 caratteri)').fill('a-browser-test-password');
    await page.getByTestId('bootstrap-submit').click();
    await page.waitForURL(`${environment.baseUrl}/`);
    await page.getByTestId('telemetry-choice-submit').click();
    await page.getByLabel('Argomento').fill('HEAD staccato');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Git');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Leggere il codice');
    await page.getByRole('button', { name: 'Crea progetto' }).click();
    await openTab(page, 'Repository');
    await page.getByRole('button', { name: 'Cartella locale' }).click();
    await page.getByLabel('Repository locale', { exact: true }).selectOption('detached');
    await page.getByRole('button', { name: 'Importa cartella locale' }).click();
    await expect(page.getByText('HEAD era staccato: per un aggiornamento scegli un branch.')).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Riferimento completo:/)).toContainText(/[0-9a-f]{40}/);
  });
});

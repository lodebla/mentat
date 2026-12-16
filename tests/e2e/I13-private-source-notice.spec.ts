import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openTab } from '../../packages/testing/src/browser';

// I13: a local folder is a private source without any token; the dashboard shows the notice of a private source for it.
test.describe('private source notice', () => {
  let root: string;
  let environment: TestEnvironment;
  let code: string;
  let endpointCredentialId: string;
  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-i13-browser-'));
    const repository = join(root, 'learner', 'appunti');
    mkdirSync(repository, { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repository, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.name', 'Learner');
    git('config', 'user.email', 'learner@example.test');
    writeFileSync(join(repository, 'README.md'), 'appunti\n');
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

  test('a local folder imported without a token shows the notice of a private source', async ({ page }) => {
    await page.goto(`${environment.baseUrl}/bootstrap`);
    await page.getByLabel('Codice monouso').fill(code);
    await page.getByLabel('Email').fill('i13-browser@example.test');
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
    await page.getByLabel('Argomento').fill('Appunti locali');
    await page.getByLabel('Cosa ti aspetti di sapere?').fill('Struttura degli appunti');
    await page.getByLabel('Cosa ti aspetti di saper fare?').fill('Ritrovare le note');
    await page.getByRole('button', { name: 'Crea progetto' }).click();
    await openTab(page, 'Repository');
    await page.getByRole('button', { name: 'Cartella locale' }).click();
    await page.getByLabel('Repository locale', { exact: true }).selectOption('appunti');
    await page.getByRole('button', { name: 'Importa cartella locale' }).click();

    // The server state first: the producer classified the source as private, without a credential.
    const projects = await page.request.get(`${environment.baseUrl}/api/projects`);
    const [project] = await projects.json() as { projectId: string }[];
    await expect.poll(async () => {
      const snapshot = await (await page.request.get(`${environment.baseUrl}/api/projects/${project!.projectId}`)).json() as {
        repositorySource: { isPrivate?: boolean; contentNotice?: string; credential?: unknown } | null;
      };
      return snapshot.repositorySource && { isPrivate: snapshot.repositorySource.isPrivate, notice: Boolean(snapshot.repositorySource.contentNotice), credential: snapshot.repositorySource.credential ?? null };
    }, { timeout: 30_000 }).toEqual({ isPrivate: true, notice: true, credential: null });

    await expect(page.getByText('refs/heads/main')).toBeVisible();
    await expect(page.getByTestId('private-source-notice')).toHaveText(/Fonte privata: .*telemetria Contenuti/);
  });
});

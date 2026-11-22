import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import type { RepositoryUpdateState } from '../../packages/contract/src/index';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';

// G17 in the browser: «Aggiorna» on the repository view of a project imported from a local Git folder. Setup through the API; every
// outcome is awaited on the server (the update is a worker job) before the view is checked.
test.describe('G17: «Aggiorna» from the repository view', () => {
  let root = '';
  let repository = '';
  let environment: TestEnvironment;
  let client: MentatClient;
  let cookie = '';
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: repository, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const commit = (content: string, message: string): string => {
    writeFileSync(join(repository, 'replica.ts'), content);
    git('add', '.');
    git('commit', '-q', '-m', message);
    return git('rev-parse', 'HEAD');
  };

  test.beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g17-browser-'));
    repository = join(root, 'learner', 'repo');
    mkdirSync(repository, { recursive: true });
    git('init', '-q', '-b', 'main');
    git('config', 'user.name', 'Learner');
    git('config', 'user.email', 'learner@example.test');
    commit('export const lag = 1;\n', 'first');
    process.env.MENTAT_REPOSITORY_ROOT = root;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const next = response.headers.get('set-cookie');
      if (next) cookie = next.split(';', 1)[0]!;
      return response;
    } });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g17-browser@example.test', username: 'learner', password: 'a-g17-browser-password', birthYear: 1990 });
    await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  });

  test.afterAll(async () => {
    await environment?.close();
    delete process.env.MENTAT_REPOSITORY_ROOT;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  async function imported(topic: string, reference?: string): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Il ritardo della replica', expectedCapabilities: 'Leggere il codice' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo', ...(reference === undefined ? {} : { reference }) });
    await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    return projectId;
  }

  /** The server fact first: the latest update of the project, once the worker has recorded its outcome. */
  async function settled(projectId: string, status: RepositoryUpdateState['status']): Promise<void> {
    await expect.poll(async () => (await client.getProject(projectId)).repositoryUpdate?.status, { timeout: 60_000 }).toBe(status);
  }

  async function open(page: Page): Promise<void> {
    const separator = cookie.indexOf('=');
    await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
    await page.goto(environment.baseUrl!);
  }

  test('«Aggiorna» answers «Già aggiornato» on the same commit, then shows the passage to the new one', async ({ page }) => {
    const first = git('rev-parse', 'HEAD');
    const projectId = await imported('Aggiorna dal browser');
    await open(page);
    const view = page.getByTestId(`repository-update-${projectId}`);
    await expect(view.getByRole('button', { name: 'Scegli un altro riferimento' })).toHaveCount(0);

    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'up_to_date');
    await expect(view.getByRole('status')).toHaveText('Già aggiornato.');

    const second = commit('export const lag = 2;\n', 'second');
    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'updated');
    await expect(view.getByRole('status')).toHaveText(`main: da ${first.slice(0, 7)} a ${second.slice(0, 7)}`);
    await expect(page.getByText(second, { exact: true })).toBeVisible();
  });

  test('a branch that disappeared keeps the copy and offers the published references; a fixed commit offers «Scegli un altro riferimento»', async ({ page }) => {
    git('checkout', '-q', '-b', 'topic');
    const topic = commit('export const lag = 3;\n', 'topic');
    git('checkout', '-q', 'main');
    const main = git('rev-parse', 'main');
    const projectId = await imported('Branch sparito dal browser', 'topic');
    git('branch', '-q', '-D', 'topic');
    await open(page);
    const view = page.getByTestId(`repository-update-${projectId}`);

    await view.getByRole('button', { name: 'Aggiorna', exact: true }).click();
    await settled(projectId, 'reference_missing');
    await expect(view.getByRole('status')).toHaveText('Il branch topic non esiste più su local:repo.');
    await expect(view.getByText(`La copia corrente resta quella del commit ${topic.slice(0, 7)}.`)).toBeVisible();
    await expect(view.getByRole('button', { name: 'Aggiorna', exact: true })).toHaveCount(0);
    await view.getByRole('list', { name: 'Riferimenti disponibili' }).getByRole('button', { name: `main — ${main.slice(0, 7)}` }).click();
    await settled(projectId, 'updated');
    await expect(view.getByRole('status')).toHaveText(`main: da ${topic.slice(0, 7)} a ${main.slice(0, 7)}`);

    const older = git('rev-parse', 'main~1');
    const fixedId = await imported('Commit fisso dal browser', older);
    await page.reload();
    const fixed = page.getByTestId(`repository-update-${fixedId}`);
    await expect(fixed.getByRole('button', { name: 'Scegli un altro riferimento' })).toBeVisible();
    await expect(fixed.getByRole('button', { name: 'Aggiorna', exact: true })).toHaveCount(0);
    await fixed.getByRole('button', { name: 'Scegli un altro riferimento' }).click();
    await fixed.getByLabel('Branch, tag o commit').fill('main');
    await fixed.getByRole('button', { name: 'Aggiorna a questo riferimento' }).click();
    await settled(fixedId, 'updated');
    await expect(fixed.getByRole('status')).toHaveText(`main: da ${older.slice(0, 7)} a ${main.slice(0, 7)}`);
  });
});

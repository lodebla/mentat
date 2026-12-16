import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openTab } from '../../packages/testing/src/browser';

let root = '';
let commit = '';
const previous = { root: process.env.MENTAT_REPOSITORY_ROOT, build: process.env.MENTAT_BUILD_INFO_FILE };

interface Session { environment: TestEnvironment; client: MentatClient; cookie: () => string }

async function start(name: string, buildCommit: string): Promise<Session> {
  const file = join(root, `build-${name}.json`);
  writeFileSync(file, JSON.stringify({ repositoryUrl: 'local:mentat', commit: buildCommit, version: '1.2.3' }));
  process.env.MENTAT_BUILD_INFO_FILE = file;
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  let cookie = '';
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: `${name}@example.test`, username: 'learner', password: 'a-long-g10-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  return { environment, client, cookie: () => cookie };
}

async function open(page: Page, session: Session): Promise<void> {
  const cookie = session.cookie();
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: session.environment.baseUrl! }]);
  await page.goto(session.environment.baseUrl!);
}

/** «Impara Mentat» sits behind «Oppure studia il codice di Mentat» in the composer: one click, and the offer is shown. */
async function openLearnMentat(page: Page): Promise<void> {
  await page.getByTestId('composer-learn-mentat').click();
  await expect(page.getByRole('region', { name: 'Impara Mentat' })).toBeVisible();
}

test.beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g10-browser-'));
  const source = join(root, 'learner', 'mentat');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  writeFileSync(join(source, 'README.md'), 'Mentat\n');
  git('add', '.'); git('commit', '-m', 'release'); git('tag', 'v1.2.3');
  commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
  process.env.MENTAT_REPOSITORY_ROOT = root;
});

test.afterAll(() => {
  for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

test('«Impara Mentat» creates the project on the installed commit with one action', async ({ page }) => {
  const session = await start('g10-browser-commit', commit);
  try {
    await open(page, session);
    await openLearnMentat(page);
    await expect(page.getByRole('region', { name: 'Impara Mentat' }).getByText(`commit ${commit.slice(0, 12)}`)).toBeVisible();
    await expect(page.getByTestId('learn-mentat-url')).toHaveCount(0);
    await page.getByTestId('learn-mentat-create').click();
    await expect.poll(async () => {
      const [summary] = await session.client.listProjects();
      return summary ? (await session.client.getProject(summary.projectId)).repositoryImport?.status : undefined;
    }, { timeout: 60_000 }).toBe('completed');
    // The created project is the one shown: its header carries title, status and the «follows the installed version» note.
    const [created] = await session.client.listProjects();
    await expect(page.getByTestId(`project-workspace-${created!.projectId}`).locator('header.project-head').filter({ hasText: 'Segue la versione installata' })).toContainText(/Impara Mentat\s*In preparazione/);
  } finally { await session.environment.close(); }
});

test('a build without a commit asks for URL and reference, proposing the version tag', async ({ page }) => {
  const session = await start('g10-browser-nocommit', '');
  try {
    await open(page, session);
    await openLearnMentat(page);
    await expect(page.getByTestId('learn-mentat-url')).toHaveValue('local:mentat');
    await expect(page.getByTestId('learn-mentat-ref')).toHaveValue('v1.2.3');
    await page.getByTestId('learn-mentat-create').click();
    await expect.poll(async () => {
      const [summary] = await session.client.listProjects();
      return summary ? (await session.client.getProject(summary.projectId)).repositoryImport?.status : undefined;
    }, { timeout: 60_000 }).toBe('completed');
    const [summary] = await session.client.listProjects();
    await expect(session.client.getProject(summary!.projectId)).resolves.toMatchObject({ repositorySource: { ref: 'refs/tags/v1.2.3', snapshot: { commit } } });
    await expect(page.getByTestId(`project-workspace-${summary!.projectId}`).locator('header.project-head').filter({ hasText: 'Segue la versione installata' })).toContainText(/Impara Mentat\s*In preparazione/);
  } finally { await session.environment.close(); }
});

test('a local repository is announced like a remote one: recipients shown before creating, creation blocked while the disclosure is unavailable', async ({ page }) => {
  const session = await start('g10-browser-local', commit); // the fixture build points at «local:mentat»
  try {
    await page.route('**/api/account/provider-disclosures', (route) => route.fulfill({ status: 500, contentType: 'application/json', body: '{"code":"unavailable","message":"Unavailable."}' }));
    await open(page, session);
    await openLearnMentat(page);
    const region = page.getByRole('region', { name: 'Impara Mentat' });
    await expect(region.getByText(/Il contenuto verrà inviato a: informativa non disponibile/)).toBeVisible();
    await expect(page.getByTestId('learn-mentat-create')).toBeDisabled();

    await page.unroute('**/api/account/provider-disclosures');
    await page.reload();
    await openLearnMentat(page);
    await expect(region.getByText(/Il contenuto verrà inviato a: nessun provider configurato/)).toBeVisible();
    await expect(region.getByText(/La cartella locale è privata/)).toBeVisible();
    await expect(page.getByTestId('learn-mentat-create')).toBeEnabled();
  } finally { await session.environment.close(); }
});

test('G20: the notice is announced, leaving the installed version is said on the fields, and «Riprova» never shows while an update runs', async ({ page }) => {
  test.setTimeout(150_000);
  const source = join(root, 'learner', 'mentat');
  writeFileSync(join(source, 'README.md'), 'Mentat next\n');
  execFileSync('git', ['commit', '-qam', 'next'], { cwd: source });
  const next = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
  const session = await start('g20-browser-follow', next);
  try {
    const { projectId } = await session.client.createLearnMentatProject({ commandId: newCommandId() });
    const project = () => session.client.getProject(projectId);
    await expect.poll(async () => (await project()).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    await open(page, session);
    // The project's page (its link opens the conversation, which covers the tabs). This test runs its own server: only the hash changes.
    await page.evaluate((id) => { window.location.hash = `project-${id}`; }, projectId);
    await openTab(page, 'Repository');
    const view = page.getByTestId(`repository-update-${projectId}`);

    // A manual choice: the form says on its fields that it leaves the installed version, the notice is a status.
    await view.getByRole('button', { name: 'Scegli un altro riferimento' }).click();
    const leaves = 'Scegliendo un altro riferimento o repository il progetto smette di seguire la versione installata.';
    await expect(view.getByLabel('Branch, tag o commit')).toHaveAccessibleDescription(leaves);
    await expect(view.getByLabel('Repository (vuoto: lo stesso)')).toHaveAccessibleDescription(leaves);
    await view.getByLabel('Branch, tag o commit').fill('v1.2.3');
    await view.getByRole('button', { name: 'Aggiorna a questo riferimento' }).click();
    await expect.poll(async () => (await project()).repositoryUpdate?.status, { timeout: 60_000 }).toBe('updated');
    await expect(view.getByRole('status').filter({ hasText: 'Il progetto non segue più la versione installata' })).toBeVisible();

    // «Segui la versione installata» while the worker is down: the update waits, and nothing offers «Riprova» as if it had failed.
    await session.environment.stopWorkersGracefully();
    await view.getByRole('button', { name: 'Segui la versione installata' }).click();
    await expect.poll(async () => (await project()).repositoryUpdate?.status, { timeout: 30_000 }).toBe('updating');
    await expect(view.getByText('Il progetto non segue più la versione installata')).toHaveCount(0);
    await expect(view.getByRole('button', { name: 'Riprova' })).toHaveCount(0);
    await expect(view.getByText(/Stai studiando/)).toHaveCount(0);

    await session.environment.startWorker();
    await expect.poll(async () => (await project()).repositoryUpdate?.status, { timeout: 60_000 }).toBe('updated');
    await expect(view.getByRole('status').filter({ hasText: 'Impara Mentat è passato alla versione 1.2.3: 0 riferimenti cambiati' })).toBeVisible();
  } finally { await session.environment.close(); }
});

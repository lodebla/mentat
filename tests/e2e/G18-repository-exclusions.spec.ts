import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from './support/audited-test';
import { MentatClient, newCommandId } from '../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../packages/testing/src/index';
import { openOnlyProject, openTab } from '../../packages/testing/src/browser';

let root = '';
let repo = '';
let cookie = '';
let environment: TestEnvironment;
let client: MentatClient;
let projectId: string;
const path = 'src/lag.ts';
const priorRoot = process.env.MENTAT_REPOSITORY_ROOT;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

test.beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g18-browser-'));
  repo = join(root, 'learner', 'repo');
  mkdirSync(join(repo, 'src'), { recursive: true });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Learner');
  git('config', 'user.email', 'learner@example.test');
  writeFileSync(join(repo, path), 'export const lag = 1;\n');
  git('add', '.');
  git('commit', '-m', 'first');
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g18-browser@example.test', username: 'learner', password: 'a-g18-browser-password', birthYear: 1990 });
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: true, quality: false, content: false } });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Esclusioni dal browser', goal: { expectedKnowledge: 'Il ritardo della replica', expectedCapabilities: 'Leggere il codice' } }));
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
});

test.afterAll(async () => {
  await environment?.close();
  if (priorRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
  else process.env.MENTAT_REPOSITORY_ROOT = priorRoot;
  if (root) rmSync(root, { recursive: true, force: true });
});

test('Applica la bozza sul commit fissato, reincludendo il file senza riscrivere il vecchio resoconto', async ({ page }) => {
  const previous = (await client.getProject(projectId)).repositorySource!.snapshot;
  writeFileSync(join(repo, path), 'export const lag = 2;\n');
  git('add', '.');
  git('commit', '-m', 'tip advanced');
  const separator = cookie.indexOf('=');
  await page.context().addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment.baseUrl! }]);
  await openOnlyProject(page, environment.baseUrl!);
  await openTab(page, 'Repository');
  const section = page.getByTestId(`repository-update-${projectId}`);
  const editor = section.getByLabel('Percorsi da escludere');
  const apply = section.getByRole('button', { name: 'Applica', exact: true });
  await expect(apply).toBeDisabled();
  await editor.fill(path);
  expect((await client.getProject(projectId)).repositorySource?.snapshot).toEqual(previous);
  await apply.click();
  await expect.poll(async () => (await client.getProject(projectId)).repositorySource?.snapshot.excludedPaths, { timeout: 30_000 }).toEqual([path]);
  const excluded = (await client.getProject(projectId)).repositorySource!.snapshot;
  expect(excluded.commit).toBe(previous.commit);
  await expect(section.getByRole('status')).toHaveText(`Esclusioni applicate al commit ${previous.commit.slice(0, 7)}.`);
  await expect(page.getByRole('list', { name: 'Esclusioni del repository' })).toContainText(path);

  await editor.fill('');
  await apply.click();
  await expect.poll(async () => (await client.getProject(projectId)).repositorySource?.snapshot.excludedPaths, { timeout: 30_000 }).toEqual([]);
  expect(await client.readRepositoryFile(projectId, path)).toMatchObject({ content: 'export const lag = 1;\n' });
  await expect(page.getByRole('list', { name: 'Esclusioni del repository', exact: true })).toHaveCount(0);
  await section.getByText('Resoconto dei riferimenti', { exact: true }).click();
  await section.getByRole('button', { name: 'Consulta la copia precedente' }).click();
  await expect(section.getByRole('list', { name: 'Esclusioni della copia precedente' })).toContainText(path);
});

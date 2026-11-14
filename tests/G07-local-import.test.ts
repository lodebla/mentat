import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let root: string;
let cookie = '';
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-local-repos-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'learner@example.test');
  git('config', 'user.name', 'Learner');
  writeFileSync(join(source, 'README.md'), 'committed\n');
  git('add', '.');
  git('commit', '-m', 'fixture');
  writeFileSync(join(source, 'README.md'), 'uncommitted\n');
  process.env.MENTAT_LOCAL_REPOSITORY_ROOT = root;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
}, 90_000);

afterAll(async () => {
  await environment?.close();
  delete process.env.MENTAT_LOCAL_REPOSITORY_ROOT;
  if (root) rmSync(root, { recursive: true, force: true });
}, 30_000);

it('imports only the committed branch from the learner local repository', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'local@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Local Git', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Read files' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  expect((await client.getProject(project.projectId)).repositorySource?.ref).toBe('refs/heads/main');
  await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ content: 'committed\n' });
}, 90_000);

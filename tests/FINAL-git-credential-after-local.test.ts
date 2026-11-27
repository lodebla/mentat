// FINAL (revisione, voce Spec 3): dopo un'importazione `local:` il progetto ha una fonte con un id casuale; il learner che
// passa al remoto privato salva la credenziale col progetto (come fa la dashboard e come la cerca il worker) e non riceve 404.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let root: string;
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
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
  root = mkdtempSync(join(tmpdir(), 'mentat-final-local-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'learner@example.test');
  git('config', 'user.name', 'Learner');
  writeFileSync(join(source, 'README.md'), 'local\n');
  git('add', '.');
  git('commit', '-m', 'fixture');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
}, 90_000);

afterAll(async () => {
  await environment?.close();
  if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
  else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
  if (root) rmSync(root, { recursive: true, force: true });
}, 30_000);

it('saves a Git credential for the project after a local import', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'local-then-private@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Da locale a privato', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Leggere' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.importRepository(projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');

  const saved = await client.saveGitCredential({ sourceId: projectId, origin: 'https://git.example.test', token: 'a-private-git-token' });
  expect(saved).toMatchObject({ sourceId: projectId, origin: 'https://git.example.test' });
  expect((await client.getGitCredentials()).map((credential) => credential.sourceId)).toContain(projectId);

  // Another learner's project stays out of reach.
  await expect(client.saveGitCredential({ sourceId: crypto.randomUUID(), origin: 'https://git.example.test', token: 'a-private-git-token' })).rejects.toMatchObject({ status: 404 });
});

// Acceptance tests written by the orchestrator BEFORE the implementation of G10.
// Public API only, with controlled build metadata (`MENTAT_BUILD_INFO_FILE`, read by packages/instance/src/build-info.ts)
// and a local Git repository standing in for the Mentat forge (`local:` sources under `MENTAT_REPOSITORY_ROOT`, as in G07).
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumptions to adapt (and log): «Impara Mentat» is created with `client.createLearnMentatProject({ commandId })`,
// optionally `{ url, ref }` when the build has no commit; the snapshot exposes `learnMentat: { follow: 'installed_version' }`
// on that project only, and `getLearnMentatStatus()` tells whether a commit is embedded and which tag is proposed.
// Each build-info variant runs in its own environment because the file is read at startup.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let root = '';
let releaseCommit = '';
const previous = { root: process.env.MENTAT_REPOSITORY_ROOT, build: process.env.MENTAT_BUILD_INFO_FILE };

function signedClient(environment: TestEnvironment): MentatClient {
  let cookie = '';
  return new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function start(build: object, email: string): Promise<{ environment: TestEnvironment; client: MentatClient }> {
  const file = join(root, `build-${email}.json`);
  writeFileSync(file, JSON.stringify(build));
  process.env.MENTAT_BUILD_INFO_FILE = file;
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  const client = signedClient(environment);
  await client.bootstrap({ code: await createBootstrapCode(environment), email: `${email}@example.test`, username: 'learner', password: 'a-long-g10-password', birthYear: 1990 });
  return { environment, client };
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g10-'));
  const source = join(root, 'learner', 'mentat');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'release@example.test');
  git('config', 'user.name', 'Release');
  writeFileSync(join(source, 'README.md'), 'Mentat release\n');
  git('add', '.');
  git('commit', '-m', 'release');
  git('tag', 'v1.2.3');
  releaseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
  // The branch moves on after the release: the project must stay on the installed commit.
  writeFileSync(join(source, 'README.md'), 'Mentat after the release\n');
  git('commit', '-am', 'later');
  process.env.MENTAT_REPOSITORY_ROOT = root;
});

afterAll(() => {
  for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('G10 acceptance: «Impara Mentat» studies the installed build', () => {
  it('imports the build repository at the installed commit and follows the installed version, unlike ordinary repository projects', async () => {
    const { environment, client } = await start({ repositoryUrl: 'local:mentat', commit: releaseCommit, version: '1.2.3' }, 'g10-commit');
    try {
      const { projectId } = await client.createLearnMentatProject({ commandId: newCommandId() });
      await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      const project = await client.getProject(projectId);
      expect(project.repositorySource).toMatchObject({ ref: releaseCommit });
      expect(project.learnMentat).toMatchObject({ follow: 'installed_version' });
      await expect(client.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'Mentat release\n' });

      const ordinary = await client.createProject({ commandId: newCommandId(), topic: 'Altro repository', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Leggere' } });
      await expect.poll(async () => (await client.getProject(ordinary.projectId)).status, { timeout: 30_000 }).toBe('ready');
      await client.importRepository(ordinary.projectId, { commandId: newCommandId(), url: 'local:mentat' });
      await expect.poll(async () => (await client.getProject(ordinary.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      expect((await client.getProject(ordinary.projectId)).learnMentat ?? null).toBeNull();
    } finally { await environment.close(); }
  }, 180_000);

  it('a build without a commit asks the learner for URL and reference, proposing the version tag', async () => {
    const { environment, client } = await start({ repositoryUrl: 'local:mentat', commit: '', version: '1.2.3' }, 'g10-nocommit');
    try {
      const status = await client.getLearnMentatStatus();
      expect(status).toMatchObject({ commit: null, proposedRef: 'v1.2.3' });
      await expect(client.createLearnMentatProject({ commandId: newCommandId() })).rejects.toMatchObject({ status: 400 });
      const { projectId } = await client.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat', ref: 'v1.2.3' });
      await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      await expect(client.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'Mentat release\n' });
    } finally { await environment.close(); }
  }, 180_000);
});

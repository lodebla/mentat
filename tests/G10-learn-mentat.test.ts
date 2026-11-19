// «Impara Mentat» at the public API with controlled build metadata (`MENTAT_BUILD_INFO_FILE`) and local Git repositories
// standing in for the forge. The build file is read at startup, so each build variant runs in its own environment.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let root = '';
const commits: Record<'mentat' | 'fork', string> = { mentat: '', fork: '' };
const previous = {
  root: process.env.MENTAT_REPOSITORY_ROOT,
  build: process.env.MENTAT_BUILD_INFO_FILE,
  override: process.env.MENTAT_LEARN_REPOSITORY_URL,
};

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

function writeBuild(name: string, build: object): string {
  const file = join(root, `build-${name}.json`);
  writeFileSync(file, JSON.stringify(build));
  return file;
}

async function start(name: string, build: object, override?: string): Promise<{ environment: TestEnvironment; client: MentatClient }> {
  process.env.MENTAT_BUILD_INFO_FILE = writeBuild(name, build);
  if (override === undefined) delete process.env.MENTAT_LEARN_REPOSITORY_URL;
  else process.env.MENTAT_LEARN_REPOSITORY_URL = override;
  const environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  const client = signedClient(environment);
  await client.bootstrap({ code: await createBootstrapCode(environment), email: `${name}@example.test`, username: 'learner', password: 'a-long-g10-password', birthYear: 1990 });
  return { environment, client };
}

function repository(name: 'mentat' | 'fork', readme: string): void {
  const source = join(root, 'learner', name);
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'release@example.test');
  git('config', 'user.name', 'Release');
  writeFileSync(join(source, 'README.md'), readme);
  git('add', '.');
  git('commit', '-m', 'release');
  commits[name] = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g10-api-'));
  repository('mentat', 'Mentat\n');
  repository('fork', 'A fork of Mentat\n');
  process.env.MENTAT_REPOSITORY_ROOT = root;
});

afterAll(() => {
  for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build], ['MENTAT_LEARN_REPOSITORY_URL', previous.override]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('G10: «Impara Mentat» from the installed build', () => {
  it('studies the fork embedded in the build and lets the administrator override it, without leaking the choice to other builds', async () => {
    const embedded = await start('g10-fork', { repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0' });
    try {
      await expect(embedded.client.getLearnMentatStatus()).resolves.toEqual({ repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0', proposedRef: null });
      const { projectId } = await embedded.client.createLearnMentatProject({ commandId: newCommandId() });
      await expect.poll(async () => (await embedded.client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      const project = await embedded.client.getProject(projectId);
      expect(project.repositorySource).toMatchObject({ url: 'local:fork', ref: commits.fork, snapshot: { commit: commits.fork } });
      await expect(embedded.client.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'A fork of Mentat\n' });
    } finally { await embedded.environment.close(); }

    const overridden = await start('g10-override', { repositoryUrl: 'local:does-not-exist', commit: commits.mentat, version: '2.0.0' }, 'local:mentat');
    try {
      await expect(overridden.client.getLearnMentatStatus()).resolves.toMatchObject({ repositoryUrl: 'local:mentat', commit: commits.mentat });
      const { projectId } = await overridden.client.createLearnMentatProject({ commandId: newCommandId() });
      await expect.poll(async () => (await overridden.client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      await expect(overridden.client.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'Mentat\n' });
    } finally { await overridden.environment.close(); }
  }, 240_000);

  it('does not start without build metadata, while a build with an empty or unknown commit asks for URL and reference', async () => {
    process.env.MENTAT_BUILD_INFO_FILE = join(root, 'absent', 'build-info.json');
    await expect(createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true }))
      .rejects.toThrow(/Build metadata .* is missing or unreadable/);

    const unknown = await start('g10-unknown', { repositoryUrl: 'local:mentat', commit: 'unknown', version: 'dev' });
    try {
      await expect(unknown.client.getLearnMentatStatus()).resolves.toMatchObject({ commit: null, proposedRef: null });
      await expect(unknown.client.createLearnMentatProject({ commandId: newCommandId(), url: 'http://insecure.example/mentat', ref: 'main' }))
        .rejects.toMatchObject({ status: 400 });
      await expect(unknown.client.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat' }))
        .rejects.toMatchObject({ status: 400 });
      const { projectId } = await unknown.client.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat', ref: 'main' });
      await expect.poll(async () => (await unknown.client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
      expect((await unknown.client.getProject(projectId)).learnMentat).toEqual({ follow: 'installed_version' });
    } finally { await unknown.environment.close(); }
  }, 240_000);

  it('rejects an unusable commit as a configuration error and refuses a different repository when the build fixes the commit', async () => {
    const broken = await start('g10-broken', { repositoryUrl: 'local:mentat', commit: 'abc123', version: '1.0.0' });
    try {
      await expect(broken.client.getLearnMentatStatus()).rejects.toMatchObject({ status: 503, code: 'configuration_error' });
      await expect(broken.client.createLearnMentatProject({ commandId: newCommandId() })).rejects.toMatchObject({ status: 503, code: 'configuration_error' });
      expect(await broken.client.listProjects()).toEqual([]);
    } finally { await broken.environment.close(); }

    const fixed = await start('g10-fixed', { repositoryUrl: 'local:mentat', commit: commits.mentat, version: '1.0.0' });
    try {
      await expect(fixed.client.createLearnMentatProject({ commandId: newCommandId(), url: 'local:fork', ref: 'main' })).rejects.toMatchObject({ status: 400 });
      expect(await fixed.client.listProjects()).toEqual([]);

      const commandId = newCommandId();
      const first = await fixed.client.createLearnMentatProject({ commandId });
      const replay = await fixed.client.createLearnMentatProject({ commandId });
      expect(replay).toEqual(first);
      expect(await fixed.client.listProjects()).toHaveLength(1);
    } finally { await fixed.environment.close(); }
  }, 240_000);

  it('follows the ordinary import rules: a build address outside the public network fails the import and keeps the project', async () => {
    const blocked = await start('g10-blocked', { repositoryUrl: 'https://127.0.0.1/mentat.git', commit: commits.mentat, version: '1.0.0' });
    try {
      const { projectId } = await blocked.client.createLearnMentatProject({ commandId: newCommandId() });
      await expect.poll(async () => (await blocked.client.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('failed');
      const project = await blocked.client.getProject(projectId);
      expect(project).toMatchObject({ status: 'ready', repositorySource: null, learnMentat: { follow: 'installed_version' }, repositoryImport: { errorCode: 'address_blocked' } });
    } finally { await blocked.environment.close(); }
  }, 240_000);

  it('answers the replay of an accepted command with its receipt after an upgrade, an override or a broken build, and still refuses a different request', async () => {
    const started = await start('g10-replay', { repositoryUrl: 'local:mentat', commit: commits.mentat, version: '1.0.0' });
    const buildFile = process.env.MENTAT_BUILD_INFO_FILE!;
    // The port may change with the restart: sign in again on the current address.
    const signedIn = async (): Promise<MentatClient> => {
      const client = signedClient(started.environment);
      await client.login({ identifier: 'g10-replay@example.test', password: 'a-long-g10-password' });
      return client;
    };
    try {
      const commandId = newCommandId();
      const first = await started.client.createLearnMentatProject({ commandId });
      await expect.poll(async () => (await started.client.getProject(first.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');

      for (const build of [
        { repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0' }, // the next release
        { repositoryUrl: 'local:mentat', commit: 'unknown', version: 'dev' }, // a build without commit, which would ask for URL and reference
        { repositoryUrl: 'local:mentat', commit: 'abc123', version: '3.0.0' }, // a configuration error
      ]) {
        writeFileSync(buildFile, JSON.stringify(build));
        await started.environment.restart();
        const client = await signedIn();
        await expect(client.createLearnMentatProject({ commandId })).resolves.toEqual(first);
        expect(await client.listProjects()).toHaveLength(1);
      }
      const again = await signedIn();
      await expect(again.createLearnMentatProject({ commandId, url: 'local:fork', ref: 'main' })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
      expect(await again.listProjects()).toHaveLength(1);
    } finally { await started.environment.close(); }
  }, 300_000);
});

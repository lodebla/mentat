// «Impara Mentat» at the public API with controlled build metadata (`MENTAT_BUILD_INFO_FILE`) and local Git repositories
// standing in for the forge. The build file is read at startup: one environment is restarted with each build variant
// (and with the administrator's `MENTAT_LEARN_REPOSITORY_URL` override as a restart option), always as the same account.
// Projects of earlier variants stay in that account, so project counts are compared with the count before each step.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let root = '';
let buildFile = '';
let environment: TestEnvironment;
const account = { email: 'g10@example.test', password: 'a-long-g10-password' };
const commits: Record<'mentat' | 'fork', string> = { mentat: '', fork: '' };
const previous = {
  root: process.env.MENTAT_REPOSITORY_ROOT,
  build: process.env.MENTAT_BUILD_INFO_FILE,
  override: process.env.MENTAT_LEARN_REPOSITORY_URL,
};

function signedClient(): MentatClient {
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

/** Installs `build` (and the override, `null` for none) by restarting web and worker, and signs in on the current address. */
async function useBuild(build: object, learnRepositoryUrl: string | null = null): Promise<MentatClient> {
  writeFileSync(buildFile, JSON.stringify(build));
  await environment.restart({ learnRepositoryUrl });
  const client = signedClient();
  await client.login({ identifier: account.email, password: account.password });
  return client;
}

/** The mentat repository has a release (tagged v1.2.3) and a later commit on main: a build commit must stay on the release. */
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
  if (name !== 'mentat') return;
  git('tag', 'v1.2.3');
  writeFileSync(join(source, 'README.md'), 'Mentat after the release\n');
  git('commit', '-am', 'later');
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g10-api-'));
  repository('mentat', 'Mentat\n');
  repository('fork', 'A fork of Mentat\n');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  buildFile = join(root, 'build-info.json');
  writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit: commits.mentat, version: '1.0.0' }));
  process.env.MENTAT_BUILD_INFO_FILE = buildFile;
  delete process.env.MENTAT_LEARN_REPOSITORY_URL;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  await signedClient().bootstrap({ code: await createBootstrapCode(environment), email: account.email, username: 'learner', password: account.password, birthYear: 1990 });
}, 120_000);

afterAll(async () => {
  await environment?.close();
  for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build], ['MENTAT_LEARN_REPOSITORY_URL', previous.override]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('G10: «Impara Mentat» from the installed build', () => {
  it('studies the fork embedded in the build and lets the administrator override it, without leaking the choice to other builds', async () => {
    const embedded = await useBuild({ repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0' });
    await expect(embedded.getLearnMentatStatus()).resolves.toEqual({ repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0', proposedRef: null });
    const fork = await embedded.createLearnMentatProject({ commandId: newCommandId() });
    await expect.poll(async () => (await embedded.getProject(fork.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    expect((await embedded.getProject(fork.projectId)).repositorySource).toMatchObject({ url: 'local:fork', ref: commits.fork, snapshot: { commit: commits.fork } });
    await expect(embedded.readRepositoryFile(fork.projectId, 'README.md')).resolves.toMatchObject({ content: 'A fork of Mentat\n' });

    const overridden = await useBuild({ repositoryUrl: 'local:does-not-exist', commit: commits.mentat, version: '2.0.0' }, 'local:mentat');
    await expect(overridden.getLearnMentatStatus()).resolves.toMatchObject({ repositoryUrl: 'local:mentat', commit: commits.mentat });
    const { projectId } = await overridden.createLearnMentatProject({ commandId: newCommandId(), scorePredictions: true });
    await expect.poll(async () => (await overridden.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    const project = await overridden.getProject(projectId);
    // The installed commit, not the branch that moved on after the release.
    expect(project.repositorySource).toMatchObject({ ref: commits.mentat });
    expect(project.learnMentat).toMatchObject({ follow: 'installed_version' });
    await expect(overridden.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'Mentat\n' });

    // An ordinary project importing the same repository does not follow the installed version.
    const ordinary = await overridden.createProject({ commandId: newCommandId(), topic: 'Altro repository', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Leggere' } });
    await expect.poll(async () => (await overridden.getProject(ordinary.projectId)).status, { timeout: 60_000 }).toBe('ready');
    await overridden.importRepository(ordinary.projectId, { commandId: newCommandId(), url: 'local:mentat' });
    await expect.poll(async () => (await overridden.getProject(ordinary.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    expect((await overridden.getProject(ordinary.projectId)).learnMentat ?? null).toBeNull();
  }, 300_000);

  it('does not start without build metadata, while a build with an empty or unknown commit asks for URL and reference', async () => {
    process.env.MENTAT_BUILD_INFO_FILE = join(root, 'absent', 'build-info.json');
    try {
      await expect(createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true }))
        .rejects.toThrow(/Build metadata .* is missing or unreadable/);
    } finally { process.env.MENTAT_BUILD_INFO_FILE = buildFile; }

    const unknown = await useBuild({ repositoryUrl: 'local:mentat', commit: 'unknown', version: 'dev' });
    await expect(unknown.getLearnMentatStatus()).resolves.toMatchObject({ commit: null, proposedRef: null });
    await expect(unknown.createLearnMentatProject({ commandId: newCommandId(), url: 'http://insecure.example/mentat', ref: 'main' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(unknown.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat' }))
      .rejects.toMatchObject({ status: 400 });
    const chosen = await unknown.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat', ref: 'main' });
    await expect.poll(async () => (await unknown.getProject(chosen.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    expect((await unknown.getProject(chosen.projectId)).learnMentat).toEqual({ follow: 'installed_version' });

    // An empty commit with a release version proposes the version tag, and the copy is taken at that tag.
    const empty = await useBuild({ repositoryUrl: 'local:mentat', commit: '', version: '1.2.3' });
    await expect(empty.getLearnMentatStatus()).resolves.toMatchObject({ commit: null, proposedRef: 'v1.2.3' });
    await expect(empty.createLearnMentatProject({ commandId: newCommandId() })).rejects.toMatchObject({ status: 400 });
    const { projectId } = await empty.createLearnMentatProject({ commandId: newCommandId(), url: 'local:mentat', ref: 'v1.2.3' });
    await expect.poll(async () => (await empty.getProject(projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    await expect(empty.readRepositoryFile(projectId, 'README.md')).resolves.toMatchObject({ content: 'Mentat\n' });
  }, 300_000);

  it('rejects an unusable commit as a configuration error and refuses a different repository when the build fixes the commit', async () => {
    const broken = await useBuild({ repositoryUrl: 'local:mentat', commit: 'abc123', version: '1.0.0' });
    const before = (await broken.listProjects()).length;
    await expect(broken.getLearnMentatStatus()).rejects.toMatchObject({ status: 503, code: 'configuration_error' });
    await expect(broken.createLearnMentatProject({ commandId: newCommandId() })).rejects.toMatchObject({ status: 503, code: 'configuration_error' });
    expect(await broken.listProjects()).toHaveLength(before);

    const fixed = await useBuild({ repositoryUrl: 'local:mentat', commit: commits.mentat, version: '1.0.0' });
    await expect(fixed.createLearnMentatProject({ commandId: newCommandId(), url: 'local:fork', ref: 'main' })).rejects.toMatchObject({ status: 400 });
    expect(await fixed.listProjects()).toHaveLength(before);
  }, 240_000);

  it('answers the replay of an accepted command with its receipt after an upgrade, an override or a broken build, and still refuses a different request', async () => {
    const started = await useBuild({ repositoryUrl: 'local:mentat', commit: commits.mentat, version: '1.0.0' });
    const before = (await started.listProjects()).length;
    const commandId = newCommandId();
    const first = await started.createLearnMentatProject({ commandId });
    await expect.poll(async () => (await started.getProject(first.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');

    let client = started;
    for (const build of [
      { repositoryUrl: 'local:fork', commit: commits.fork, version: '2.0.0' }, // the next release
      { repositoryUrl: 'local:mentat', commit: 'unknown', version: 'dev' }, // a build without commit, which would ask for URL and reference
      { repositoryUrl: 'local:mentat', commit: 'abc123', version: '3.0.0' }, // a configuration error
    ]) {
      // The port may change with the restart: `useBuild` signs in again on the current address.
      client = await useBuild(build);
      await expect(client.createLearnMentatProject({ commandId })).resolves.toEqual(first);
      expect(await client.listProjects()).toHaveLength(before + 1);
    }
    await expect(client.createLearnMentatProject({ commandId, url: 'local:fork', ref: 'main' })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
    await expect(client.createLearnMentatProject({ commandId, scorePredictions: true })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
    expect(await client.listProjects()).toHaveLength(before + 1);
  }, 300_000);
});

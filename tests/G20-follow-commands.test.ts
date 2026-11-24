// G20 at the public API, beside the acceptance: «Segui la versione installata» is idempotent on its commandId and does not share it with
// «Aggiorna»; an archived «Impara Mentat» is never written at startup (no import, no fact), even when it follows a build that changed.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const JOB_WAIT = { timeout: 60_000 };
const PASSWORD = 'a-long-g20-commands-password';
const previous = { root: process.env.MENTAT_REPOSITORY_ROOT, build: process.env.MENTAT_BUILD_INFO_FILE, override: process.env.MENTAT_LEARN_REPOSITORY_URL };
let root = '';
let buildFile = '';
let environment: TestEnvironment | undefined;
let database: DatabaseConnection | undefined;
let client: MentatClient;
const commits = { v1: '', v2: '' };

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
}

function connect(): void {
  let cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
}

async function learnMentatProject(): Promise<string> {
  const { projectId } = await client.createLearnMentatProject({ commandId: newCommandId() });
  await expect.poll(async () => (await client.getProject(projectId)).repositoryImport?.status, JOB_WAIT).toBe('completed');
  return projectId;
}

/** What the database holds for a project, archived or not: its current commit, its imports and its facts. */
async function stored(projectId: string): Promise<{ commit: string | null; imports: number; events: number }> {
  const result = await database!.pool.query<{ commit: string | null; imports: number; events: number }>(
    `SELECT (SELECT s.commit_id FROM repository_sources src JOIN repository_snapshots s ON s.id = src.current_snapshot_id WHERE src.project_id = $1) AS commit,
            (SELECT count(*)::int FROM repository_imports WHERE project_id = $1) AS imports,
            (SELECT count(*)::int FROM project_events WHERE project_id = $1) AS events`,
    [projectId],
  );
  return result.rows[0]!;
}

describe('G20: following the installed version, commands and archived projects', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g20-commands-'));
    const mentat = join(root, 'learner', 'mentat');
    mkdirSync(mentat, { recursive: true });
    git(mentat, 'init', '-b', 'main');
    git(mentat, 'config', 'user.email', 'release@example.test');
    git(mentat, 'config', 'user.name', 'Release');
    for (const version of ['v1', 'v2'] as const) {
      writeFileSync(join(mentat, 'README.md'), `Mentat ${version}\n`);
      git(mentat, 'add', '.');
      git(mentat, 'commit', '-m', version);
      commits[version] = git(mentat, 'rev-parse', 'HEAD');
    }
    buildFile = join(root, 'build.json');
    writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit: commits.v1, version: '1.0.0' }));
    process.env.MENTAT_REPOSITORY_ROOT = root;
    process.env.MENTAT_BUILD_INFO_FILE = buildFile;
    delete process.env.MENTAT_LEARN_REPOSITORY_URL;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    database = createDatabase(environment.databaseUrl);
    connect();
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g20-commands@example.test', username: 'learner', password: PASSWORD, birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build], ['MENTAT_LEARN_REPOSITORY_URL', previous.override]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('replays «Segui la versione installata» by commandId, refuses it to «Aggiorna», and never writes an archived project at startup', async () => {
    const following = await learnMentatProject();
    const archived = await learnMentatProject();
    await client.archiveProject(archived, { commandId: newCommandId() });

    // Already on the installed build: «Già aggiornato», still following, no notice.
    const commandId = newCommandId();
    const first = await client.followInstalledVersion(following, { commandId });
    await expect(client.followInstalledVersion(following, { commandId })).resolves.toEqual(first);
    await expect(client.updateRepository(following, { commandId })).rejects.toMatchObject({ status: 409, code: 'command_id_reused' });
    await expect.poll(async () => (await client.getProject(following)).repositoryUpdate?.status ?? null, JOB_WAIT).toBe('up_to_date');
    expect((await client.getProject(following)).repositoryUpdate?.updateId).toBe(first.refs.repositoryImportId);
    expect((await client.getProject(following)).learnMentat).toMatchObject({ follow: 'installed_version', studiedVersion: '1.0.0', installedVersion: '1.0.0', notice: null });

    // A new build: the project that follows moves, the archived one is left as it was.
    const before = await stored(archived);
    expect(before.commit).toBe(commits.v1);
    writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit: commits.v2, version: '2.0.0' }));
    await environment!.restart();
    connect();
    await client.login({ identifier: 'learner', password: PASSWORD });
    await expect.poll(async () => (await client.getProject(following)).repositorySource?.snapshot.commit, JOB_WAIT).toBe(commits.v2);
    expect((await client.getProject(following)).learnMentat).toMatchObject({
      studiedVersion: '2.0.0', installedVersion: '2.0.0', notice: { kind: 'updated', text: 'Impara Mentat è passato alla versione 2.0.0: 0 riferimenti cambiati' },
    });
    expect(await stored(archived)).toEqual(before);
  }, 300_000);
});

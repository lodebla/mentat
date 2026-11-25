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
/** The «Impara Mentat» project that follows the installed version, from the first test on. */
let following = '';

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

/** The priority the worker ran an import or update with: 1 interactive, -1 background. */
async function priorityOf(repositoryImportId: string): Promise<number | undefined> {
  const result = await database!.pool.query<{ priority: number }>(
    `SELECT e.priority FROM worker_executions e JOIN repository_imports i ON i.work_id = e.work_id WHERE i.id = $1 ORDER BY e.claimed_at LIMIT 1`,
    [repositoryImportId],
  );
  return result.rows[0]?.priority;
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
    following = await learnMentatProject();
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

    // Priorities: the learner's «Segui la versione installata» is interactive work, the update accepted at startup is background work.
    expect(await priorityOf(first.refs.repositoryImportId!)).toBe(1);
    expect(await priorityOf((await client.getProject(following)).repositoryUpdate!.updateId)).toBe(-1);
  }, 300_000);

  it('serves the queues while the startup scan waits, and declares a build that cannot be followed for what it is', async () => {
    const manual = await learnMentatProject();
    await client.updateRepository(manual, { commandId: newCommandId(), reference: commits.v2 });
    await expect.poll(async () => (await client.getProject(manual)).learnMentat?.follow, JOB_WAIT).toBe('manual');
    await expect.poll(async () => (await client.getProject(manual)).repositoryUpdate?.status ?? null, JOB_WAIT).toBe('up_to_date');

    // The startup scan waits on the lock of the project that follows: the worker still starts and serves the learner's «Aggiorna».
    const lock = await database!.pool.connect();
    try {
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [following]);
      writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit: commits.v1, version: '1.0.0' }));
      await environment!.restart();
      connect();
      await client.login({ identifier: 'learner', password: PASSWORD });
      const manualUpdate = await client.updateRepository(manual, { commandId: newCommandId() });
      await expect.poll(async () => (await client.getProject(manual)).repositoryUpdate?.updateId, JOB_WAIT).toBe(manualUpdate.refs.repositoryImportId);
      await expect.poll(async () => (await client.getProject(manual)).repositoryUpdate?.status ?? null, JOB_WAIT).toBe('up_to_date');
      expect((await client.getProject(following)).repositorySource?.snapshot.commit).toBe(commits.v2);
    } finally {
      await lock.query('ROLLBACK');
      lock.release();
    }
    await expect.poll(async () => (await client.getProject(following)).repositorySource?.snapshot.commit, JOB_WAIT).toBe(commits.v1);

    // An administrator's URL that cannot be imported: the build has a commit, the snapshot says why it cannot be followed.
    await environment!.restart({ learnRepositoryUrl: 'http://mentat.example.test/mentat.git' });
    connect();
    await client.login({ identifier: 'learner', password: PASSWORD });
    expect((await client.getProject(following)).learnMentat).toMatchObject({
      follow: 'installed_version', installedVersion: '1.0.0', installedCommit: commits.v1, studiedCommit: commits.v1,
      notice: { kind: 'unfollowable', text: 'Non si può seguire la versione installata 1.0.0: l’URL del repository configurato non si può importare' },
    });
    await expect(client.followInstalledVersion(following, { commandId: newCommandId() })).rejects.toMatchObject({ status: 503, code: 'configuration_error' });
    await environment!.restart({ learnRepositoryUrl: null });
  }, 300_000);
});

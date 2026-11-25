import { setTimeout as delay } from 'node:timers/promises';
import { isProjectArchived, systemCommandId, type DatabaseConnection } from '@mentat/db';
import { BuildInfoError, learnMentatBuild, type BuildInfo } from '../../../packages/instance/src/build-info';
import { normalizedRepositoryUrl, recordAcceptedRepositoryImport } from '../../web/src/lib/repository-import-command';

/** How long a project locked by a learner's command waits before the startup alignment tries it again. */
const lockedRetryMs = 500;

interface InstalledBuild {
  readonly url: string;
  readonly commit: string;
  readonly version: string;
}

/** The build recorded at this start and the «Impara Mentat» projects to align to it, decided before any import is delivered. */
export interface InstalledVersionFollow {
  readonly installed: InstalledBuild | null;
  readonly projectIds: readonly string[];
}

/**
 * G20, at every worker start, before any import is delivered: records the installed build (the one web and worker read at startup)
 * and lists, in one query, the «Impara Mentat» projects that follow it and study another commit or another repository (an upgrade, a
 * downgrade, the URL the administrator wrote over the build's) on a source that is not busy. A source busy with an import accepted
 * earlier is left as it is: no concurrent import and nothing queued behind it; the next start, or the learner's «Riprova», aligns it.
 *
 * A build that has a commit but cannot be followed (a repository URL that cannot be imported, a commit that is not an id) is recorded
 * with its problem, so the learner sees it for what it is; a build without commit has nothing to follow.
 */
export async function recordInstalledBuild(database: DatabaseConnection, build: BuildInfo, now: Date): Promise<InstalledVersionFollow> {
  let installed: InstalledBuild | null = null;
  let commit: string | null = null;
  let url = build.repositoryUrl;
  let version = build.version.trim();
  let problem: 'invalid_repository_url' | 'invalid_commit' | null = null;
  try {
    const learn = learnMentatBuild(build);
    version = learn.version;
    commit = learn.commit;
    if (commit !== null) {
      const normalized = learn.repositoryUrl.startsWith('local:') ? { href: learn.repositoryUrl } : normalizedRepositoryUrl(learn.repositoryUrl);
      if (normalized.error) {
        problem = 'invalid_repository_url';
        console.error(`«Impara Mentat» cannot follow the installed build: ${normalized.error}`);
      } else {
        url = normalized.href;
        if (version) installed = { url, commit, version };
      }
    }
  } catch (error) {
    if (!(error instanceof BuildInfoError)) throw error;
    problem = 'invalid_commit';
    console.error(`«Impara Mentat» cannot follow the installed build: ${error.message}`);
  }
  await database.pool.query(
    `INSERT INTO installed_mentat_build (singleton, repository_url, commit_id, version, problem, recorded_at) VALUES (true, $1, $2, $3, $4, $5)
     ON CONFLICT (singleton) DO UPDATE SET repository_url = EXCLUDED.repository_url, commit_id = EXCLUDED.commit_id,
       version = EXCLUDED.version, problem = EXCLUDED.problem, recorded_at = EXCLUDED.recorded_at`,
    [url, commit, version || build.version, problem, now],
  );
  if (!installed) return { installed, projectIds: [] };
  const candidates = await database.pool.query<{ project_id: string }>(
    `SELECT learn.project_id FROM learn_mentat_projects learn
     JOIN projects p ON p.id = learn.project_id
     JOIN accounts a ON a.id = p.account_id AND a.deactivated_at IS NULL
     JOIN repository_sources source ON source.project_id = p.id AND source.account_id = p.account_id
     JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
     WHERE learn.follows_installed_version AND (snapshot.commit_id <> $1 OR source.url <> $2)
       AND NOT EXISTS (SELECT 1 FROM repository_imports i WHERE i.project_id = p.id AND i.status IN ('accepted', 'running'))
     ORDER BY learn.project_id`,
    [installed.commit, installed.url],
  );
  return { installed, projectIds: candidates.rows.map(({ project_id: projectId }) => projectId) };
}

/**
 * Accepts one background update per listed project, while the worker already serves its queues. Each project is checked again under
 * its locks (idempotent: a second worker that started with the same build finds the update accepted and leaves it). A project locked by
 * a learner's command is not waited for, holding its account: it goes back to the end of the list and is tried again shortly. A failed
 * update is not retried until the next start. Stops between projects when the worker stops.
 */
export async function alignFollowingProjects(
  database: DatabaseConnection, follow: InstalledVersionFollow, now: () => Date, stopping: () => boolean,
): Promise<void> {
  const { installed } = follow;
  if (!installed) return;
  const pending = [...follow.projectIds];
  for (let projectId = pending.shift(); projectId !== undefined; projectId = pending.shift()) {
    if (stopping()) return;
    try {
      if (await alignProject(database, projectId, installed, now()) === 'locked') {
        pending.push(projectId);
        await delay(lockedRetryMs);
      }
    } catch (error) {
      // One project that cannot be aligned does not keep the others from being aligned.
      console.error('«Impara Mentat» update could not be accepted:', error instanceof Error ? error.message : 'unknown error');
    }
  }
}

async function alignProject(database: DatabaseConnection, projectId: string, installed: InstalledBuild, now: Date): Promise<'locked' | 'done'> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    // Account, then project, then source, then the «Impara Mentat» row: the order of every repository command.
    const owner = await client.query<{ id: string }>(
      `SELECT a.id FROM accounts a JOIN projects p ON p.account_id = a.id WHERE p.id = $1 AND a.deactivated_at IS NULL FOR SHARE OF a`,
      [projectId],
    );
    const accountId = owner.rows[0]?.id;
    if (!accountId) {
      await client.query('COMMIT');
      return 'done';
    }
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE SKIP LOCKED', [projectId, accountId]);
    if (!project.rowCount) {
      await client.query('ROLLBACK');
      return 'locked';
    }
    if (await isProjectArchived(client, projectId)) {
      await client.query('COMMIT');
      return 'done';
    }
    const source = await client.query<{ url: string; commit_id: string; excluded_paths: string[] }>(
      `SELECT source.url, snapshot.commit_id, snapshot.excluded_paths
       FROM repository_sources source JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
       WHERE source.project_id = $1 AND source.account_id = $2 FOR UPDATE OF source`,
      [projectId, accountId],
    );
    const current = source.rows[0];
    const active = await client.query(
      `SELECT 1 FROM repository_imports WHERE project_id = $1 AND status IN ('accepted', 'running') LIMIT 1`,
      [projectId],
    );
    const learn = await client.query<{ follows_installed_version: boolean }>(
      'SELECT follows_installed_version FROM learn_mentat_projects WHERE project_id = $1 FOR UPDATE',
      [projectId],
    );
    if (!current || active.rowCount || !learn.rows[0]?.follows_installed_version
      || (current.commit_id === installed.commit && current.url === installed.url)) {
      await client.query('COMMIT');
      return 'done';
    }
    await recordAcceptedRepositoryImport(client, {
      accountId,
      projectId,
      commandId: systemCommandId(now),
      payload: { installedCommit: installed.commit, installedVersion: installed.version },
      url: installed.url,
      reference: installed.commit,
      private: false,
      now,
      update: { previousCommit: current.commit_id, excludedPaths: current.excluded_paths, reapplyExclusions: false },
      commandType: 'follow_installed_version',
      buildVersion: installed.version,
      automatic: true,
    });
    await client.query('COMMIT');
    return 'done';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

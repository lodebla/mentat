import { isProjectArchived, systemCommandId, type DatabaseConnection } from '@mentat/db';
import { BuildInfoError, learnMentatBuild, type BuildInfo } from '../../../packages/instance/src/build-info';
import { normalizedRepositoryUrl, recordAcceptedRepositoryImport } from '../../web/src/lib/repository-import-command';

const batchSize = 100;

interface InstalledBuild {
  readonly url: string;
  readonly commit: string;
  readonly version: string;
}

/**
 * G20, at every worker start: records the installed build (the one web and worker read at startup), then accepts one update for every
 * «Impara Mentat» project that follows it and studies another commit or another repository (an upgrade, a downgrade, the URL the
 * administrator wrote over the build's). Runs before any import is delivered, so a source busy with an import accepted earlier is left
 * as it is: no concurrent import and nothing queued behind it; the next start, or the learner's «Riprova», aligns the project. A failed
 * update is not retried until the next start.
 */
export async function followInstalledVersion(database: DatabaseConnection, build: BuildInfo, now: () => Date): Promise<void> {
  let installed: InstalledBuild | null = null;
  let version = build.version.trim();
  try {
    const learn = learnMentatBuild(build);
    version = learn.version;
    const normalized = learn.repositoryUrl.startsWith('local:') ? { href: learn.repositoryUrl } : normalizedRepositoryUrl(learn.repositoryUrl);
    if (normalized.error) console.error(`«Impara Mentat» cannot follow the installed build: ${normalized.error}`);
    else if (learn.commit !== null && version) installed = { url: normalized.href, commit: learn.commit, version };
  } catch (error) {
    if (!(error instanceof BuildInfoError)) throw error;
    console.error(`«Impara Mentat» cannot follow the installed build: ${error.message}`);
  }
  await database.pool.query(
    `INSERT INTO installed_mentat_build (singleton, repository_url, commit_id, version, recorded_at) VALUES (true, $1, $2, $3, $4)
     ON CONFLICT (singleton) DO UPDATE SET repository_url = EXCLUDED.repository_url, commit_id = EXCLUDED.commit_id,
       version = EXCLUDED.version, recorded_at = EXCLUDED.recorded_at`,
    [installed?.url ?? build.repositoryUrl, installed?.commit ?? null, version || build.version, now()],
  );
  if (!installed) return;

  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const batch = await database.pool.query<{ project_id: string }>(
      `SELECT project_id FROM learn_mentat_projects WHERE follows_installed_version AND project_id > $1 ORDER BY project_id LIMIT ${batchSize}`,
      [after],
    );
    for (const { project_id: projectId } of batch.rows) {
      try {
        await alignProject(database, projectId, installed, now());
      } catch (error) {
        // One project that cannot be aligned does not keep the others (or the worker) from starting.
        console.error('«Impara Mentat» update could not be accepted:', error instanceof Error ? error.message : 'unknown error');
      }
    }
    if (batch.rows.length < batchSize) return;
    after = batch.rows[batch.rows.length - 1]!.project_id;
  }
}

async function alignProject(database: DatabaseConnection, projectId: string, installed: InstalledBuild, now: Date): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    // Account, then project, then source, then the «Impara Mentat» row: the order of every repository command.
    const owner = await client.query<{ id: string }>(
      `SELECT a.id FROM accounts a JOIN projects p ON p.account_id = a.id WHERE p.id = $1 AND a.deactivated_at IS NULL FOR SHARE OF a`,
      [projectId],
    );
    const accountId = owner.rows[0]?.id;
    const project = accountId
      ? await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, accountId])
      : null;
    if (!accountId || !project?.rowCount || await isProjectArchived(client, projectId)) {
      await client.query('COMMIT');
      return;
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
      return;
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
    });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

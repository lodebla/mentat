import type { AcceptedReceipt, ApplyRepositoryExclusionsRequest, FollowInstalledVersionRequest, Session, UpdateRepositoryRequest } from '@mentat/contract';
import { canonicalJson, isProjectArchived } from '@mentat/db';
import { errorResponse, jsonResponse, projectArchivedResponse } from './http';
import { enqueueWork, type WebRuntime } from './runtime';
import { normalizeRepositorySource, recordAcceptedRepositoryImport } from './repository-import-command';

interface ExistingCommand {
  readonly command_type: string;
  readonly payload: Record<string, unknown>;
  readonly project_id: string;
  readonly receipt: AcceptedReceipt;
  readonly work_id: string | null;
  readonly work_status: string | null;
  readonly queued_at: Date | null;
}

function conflict(message: string, conflictType: string, factId: string): Response {
  return jsonResponse({ error: 'conflict', message, conflictType, factId }, 409);
}

type RepositoryUpdateCommand =
  | { readonly type: 'update_repository'; readonly input: UpdateRepositoryRequest }
  | { readonly type: 'set_search_exclusion'; readonly input: ApplyRepositoryExclusionsRequest }
  | { readonly type: 'follow_installed_version'; readonly input: FollowInstalledVersionRequest };

/**
 * G17 «Aggiorna»: the project stays on its commit until the learner asks. The worker reads the commit the source's reference (or the
 * reference the learner chooses instead) points to now; one import or update at a time per source.
 *
 * G20, «Impara Mentat»: a reference or a repository the learner chooses stops following the installed version, in the same transaction;
 * «Segui la versione installata» (and «Riprova») follows it again and updates to the build the worker recorded at its last start. A busy
 * source refuses the command: nothing is queued behind the active import.
 */
export async function acceptRepositoryUpdate(
  runtime: WebRuntime,
  session: Session,
  projectId: string,
  command: RepositoryUpdateCommand,
): Promise<Response> {
  const { accountId } = session;
  const { input } = command;
  const commandType = command.type;
  const excludedPaths = command.type === 'set_search_exclusion' ? command.input.excludedPaths : undefined;
  const reference = command.type === 'update_repository' ? command.input.reference : undefined;
  const url = command.type === 'update_repository' ? command.input.url : undefined;

  const now = runtime.clock.now();
  const payload = excludedPaths ? { excludedPaths } : { ...(reference === undefined ? {} : { reference }), ...(url === undefined ? {} : { url }) };
  const client = await runtime.database.pool.connect();
  let receipt: AcceptedReceipt;
  let workId: string;
  let shouldQueue: boolean;
  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE',
      [accountId],
    );
    const account = eligibility.rows[0];
    if (!account || account.deactivated_at) {
      await client.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled.', 403);
    }
    if (account.password_change_required) {
      await client.query('ROLLBACK');
      return errorResponse('password_change_required', 'Choose a new password before updating a repository.', 403);
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([accountId, input.commandId])]);
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, accountId]);
    if (!project.rowCount) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
    }
    if (await isProjectArchived(client, projectId)) {
      await client.query('ROLLBACK');
      return projectArchivedResponse(projectId);
    }

    const prior = await client.query<ExistingCommand>(
      `SELECT c.command_type, c.payload, c.project_id, c.receipt, c.work_id, w.status AS work_status, w.queued_at
       FROM commands c LEFT JOIN work_items w ON w.id = c.work_id
       WHERE c.account_id = $1 AND c.command_id = $2`,
      [accountId, input.commandId],
    );
    const previous = prior.rows[0];
    if (previous) {
      if (previous.command_type !== commandType || previous.project_id !== projectId || canonicalJson(previous.payload) !== canonicalJson(payload)) {
        await client.query('ROLLBACK');
        return errorResponse('command_id_reused', 'This commandId was already used with a different operation or payload.', 409);
      }
      receipt = previous.receipt;
      workId = previous.work_id ?? '';
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
      await client.query('COMMIT');
    } else {
      const source = await client.query<{ url: string; ref: string; private: boolean; commit_id: string; excluded_paths: string[] }>(
        `SELECT source.url, source.ref, source.private, snapshot.commit_id, snapshot.excluded_paths
         FROM repository_sources source JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
         WHERE source.project_id = $1 AND source.account_id = $2 FOR UPDATE OF source`,
        [projectId, accountId],
      );
      const current = source.rows[0];
      if (!current) {
        await client.query('ROLLBACK');
        return conflict('Import a repository before updating it.', 'repository_source_missing', projectId);
      }
      const active = await client.query<{ id: string }>(
        `SELECT id FROM repository_imports WHERE project_id = $1 AND status IN ('accepted', 'running') ORDER BY accepted_at DESC LIMIT 1`,
        [projectId],
      );
      if (active.rows[0]) {
        await client.query('ROLLBACK');
        return conflict('A repository import or update is already in progress.', 'repository_import_in_progress', active.rows[0].id);
      }
      const learn = await client.query<{ follows_installed_version: boolean }>(
        'SELECT follows_installed_version FROM learn_mentat_projects WHERE project_id = $1 AND account_id = $2 FOR UPDATE',
        [projectId, accountId],
      );
      const learnMentat = learn.rows[0];
      let target = { url: current.url, reference: reference ?? current.ref, private: current.private, buildVersion: undefined as string | undefined };
      if (command.type === 'follow_installed_version') {
        if (!learnMentat) {
          await client.query('ROLLBACK');
          return conflict('Only «Impara Mentat» follows the installed version.', 'learn_mentat_project_required', projectId);
        }
        const build = await client.query<{ repository_url: string; commit_id: string | null; version: string; problem: string | null }>(
          'SELECT repository_url, commit_id, version, problem FROM installed_mentat_build WHERE singleton',
        );
        const installed = build.rows[0];
        if (installed?.problem) {
          // The build has a commit, but its configuration cannot be followed: said for what it is, not as a build without commit.
          await client.query('ROLLBACK');
          return errorResponse('configuration_error', installed.problem === 'invalid_repository_url'
            ? 'The repository URL of the installed build cannot be imported.' : 'The commit of the installed build is not a commit id.', 503);
        }
        if (!installed?.commit_id) {
          await client.query('ROLLBACK');
          return conflict('The installed build has no commit to follow.', 'installed_build_without_commit', projectId);
        }
        target = { url: installed.repository_url, reference: installed.commit_id, private: false, buildVersion: installed.version };
      } else if (url !== undefined) {
        // Another repository is a choice only «Impara Mentat» offers (a fork); it is public, under the rules of every first import.
        if (!learnMentat) {
          await client.query('ROLLBACK');
          return errorResponse('invalid_request', 'Only «Impara Mentat» can study another repository.', 400);
        }
        const normalized = normalizeRepositorySource(runtime, session, { url });
        if (normalized.error) {
          await client.query('ROLLBACK');
          return errorResponse('invalid_request', normalized.error, 400);
        }
        target = { ...target, url: normalized.href, private: false };
      }
      if (learnMentat && command.type === 'follow_installed_version') {
        await client.query('UPDATE learn_mentat_projects SET follows_installed_version = true WHERE project_id = $1', [projectId]);
      } else if (learnMentat && (reference !== undefined || url !== undefined)) {
        await client.query('UPDATE learn_mentat_projects SET follows_installed_version = false WHERE project_id = $1', [projectId]);
      }
      ({ receipt, workId } = await recordAcceptedRepositoryImport(client, {
        accountId,
        projectId,
        commandId: input.commandId,
        payload,
        url: target.url,
        reference: target.reference,
        private: target.private,
        now,
        update: { previousCommit: current.commit_id, excludedPaths: excludedPaths ?? current.excluded_paths, reapplyExclusions: excludedPaths !== undefined },
        commandType,
        ...(target.buildVersion === undefined ? {} : { buildVersion: target.buildVersion }),
      }));
      await client.query('COMMIT');
      shouldQueue = true;
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Repository update command could not be accepted:', error);
    return errorResponse('command_not_accepted', 'The repository update command could not be accepted.', 503);
  } finally {
    client.release();
  }

  if (shouldQueue && workId) {
    try {
      await enqueueWork(runtime, workId);
    } catch {
      console.error('Accepted repository update could not be queued.');
      return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
    }
  }
  return jsonResponse(receipt, 202);
}

import type { AcceptedReceipt, ApplyRepositoryExclusionsRequest, UpdateRepositoryRequest } from '@mentat/contract';
import { canonicalJson, readObjectLifecycleEvent } from '@mentat/db';
import { errorResponse, jsonResponse } from './http';
import { enqueueWork, type WebRuntime } from './runtime';
import { recordAcceptedRepositoryImport } from './repository-import-command';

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

/**
 * G17 «Aggiorna»: the project stays on its commit until the learner asks. The worker reads the commit the source's reference (or the
 * reference the learner chooses instead) points to now; one import or update at a time per source.
 */
export async function acceptRepositoryUpdate(
  runtime: WebRuntime,
  accountId: string,
  projectId: string,
  input: UpdateRepositoryRequest | ApplyRepositoryExclusionsRequest,
): Promise<Response> {
  const excludedPaths = 'excludedPaths' in input ? input.excludedPaths : undefined;
  const reference = 'reference' in input ? input.reference : undefined;
  const commandType = excludedPaths ? 'set_search_exclusion' : 'update_repository';

  const now = runtime.clock.now();
  const payload = excludedPaths ? { excludedPaths } : reference === undefined ? {} : { reference };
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
    const lifecycle = project.rowCount ? await readObjectLifecycleEvent(client, { projectId, objectType: 'project', objectId: projectId }) : null;
    if (!project.rowCount || lifecycle?.transition === 'archived') {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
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
      ({ receipt, workId } = await recordAcceptedRepositoryImport(client, {
        accountId,
        projectId,
        commandId: input.commandId,
        payload,
        url: current.url,
        reference: reference ?? current.ref,
        private: current.private,
        now,
        update: { previousCommit: current.commit_id, excludedPaths: excludedPaths ?? current.excluded_paths, reapplyExclusions: excludedPaths !== undefined },
        commandType,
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

import { Value } from '@sinclair/typebox/value';
import {
  ImportRepositoryRequestSchema,
  type AcceptedReceipt,
  type ProjectSnapshot,
} from '@mentat/contract';
import { canonicalJson, readObjectLifecycleEvent, repositoryImportWorkType } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../../../../src/lib/runtime';
import { normalizeRepositorySource, recordAcceptedRepositoryImport } from '../../../../../../src/lib/repository-import-command';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ProjectRow {
  readonly topic: string;
  readonly goal: ProjectSnapshot['goal'];
  readonly status: ProjectSnapshot['status'];
  readonly created_at: Date;
}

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

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtime = await getRuntime();
  const session = await authenticatedSession(runtime, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) {
    return errorResponse('not_found', 'Project not found.', 404);
  }
  const input: unknown = await readJson(request);
  if (!Value.Check(ImportRepositoryRequestSchema, input)) {
    return errorResponse('invalid_request', 'Provide a commandId, HTTPS repository URL, and optional reference.', 400);
  }
  const normalized = normalizeRepositorySource(runtime, session, input);
  if (normalized.error) return errorResponse('invalid_request', normalized.error, 400);

  const now = runtime.clock.now();
  const payload = {
    url: normalized.href,
    ...(input.reference === undefined ? {} : { reference: input.reference }),
    ...(input.private ? { private: true } : {}),
  };
  const poolClient = await runtime.database.pool.connect();
  let receipt: AcceptedReceipt;
  let workId: string;
  let shouldQueue: boolean;
  try {
    await poolClient.query('BEGIN');
    const eligibility = await poolClient.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE',
      [session.accountId],
    );
    const account = eligibility.rows[0];
    if (!account || account.deactivated_at) {
      await poolClient.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled.', 403);
    }
    if (account.password_change_required) {
      await poolClient.query('ROLLBACK');
      return errorResponse('password_change_required', 'Choose a new password before importing a repository.', 403);
    }
    await poolClient.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);


    const projectResult = await poolClient.query<ProjectRow>(
      'SELECT topic, goal, status, created_at FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE',
      [projectId, session.accountId],
    );
    const project = projectResult.rows[0];
    if (!project) {
      await poolClient.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
    }
    const lifecycle = await readObjectLifecycleEvent(poolClient, {
      projectId, objectType: 'project', objectId: projectId,
    });
    if (lifecycle?.transition === 'archived') {
      await poolClient.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
    }
    if (project.status !== 'ready') {
      await poolClient.query('ROLLBACK');
      return conflict('Wait until the project is ready before importing a repository.', 'project_not_ready', projectId);
    }

    const priorResult = await poolClient.query<ExistingCommand>(
      `SELECT c.command_type, c.payload, c.project_id, c.receipt, c.work_id,
              w.status AS work_status, w.queued_at
       FROM commands c LEFT JOIN work_items w ON w.id = c.work_id
       WHERE c.account_id = $1 AND c.command_id = $2`,
      [session.accountId, input.commandId],
    );
    const previous = priorResult.rows[0];
    if (previous) {
      if (
        previous.command_type !== repositoryImportWorkType
        || previous.project_id !== projectId
        || canonicalJson(previous.payload) !== canonicalJson(payload)
      ) {
        await poolClient.query('ROLLBACK');
        return errorResponse('command_id_reused', 'This commandId was already used with a different operation or payload.', 409);
      }
      receipt = previous.receipt;
      workId = previous.work_id ?? '';
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
      await poolClient.query('COMMIT');
    } else {
      const source = await poolClient.query<{ id: string }>(
        'SELECT id FROM repository_sources WHERE project_id = $1 AND account_id = $2',
        [projectId, session.accountId],
      );
      if (source.rowCount !== 0) {
        await poolClient.query('ROLLBACK');
        return conflict('This project already has a Git source.', 'repository_source_exists', source.rows[0]?.id ?? projectId);
      }

      const active = await poolClient.query<{ id: string }>(
        `SELECT id FROM repository_imports
         WHERE project_id = $1 AND status IN ('accepted', 'running')
         ORDER BY accepted_at DESC LIMIT 1 FOR UPDATE`,
        [projectId],
      );
      if (active.rowCount !== 0) {
        await poolClient.query('ROLLBACK');
        return conflict('A repository import is already in progress.', 'repository_import_in_progress', active.rows[0]?.id ?? projectId);
      }

      const priorImportResult = await poolClient.query<{ id: string; url: string; status: string }>(
        `SELECT i.id, i.url, i.status FROM repository_imports i
         JOIN work_items import_work ON import_work.id = i.work_id
         WHERE i.project_id = $1
         ORDER BY i.accepted_at DESC, import_work.accepted_seq DESC LIMIT 1 FOR UPDATE OF i`,
        [projectId],
      );
      const priorImport = priorImportResult.rows[0];
      if (priorImport?.status === 'redirect_required' && priorImport.url !== normalized.href) {
        await poolClient.query(
          `DELETE FROM secret_credentials WHERE owner_kind = 'account' AND account_id = $1
           AND kind = 'git_token' AND source_id = $2 AND source_origin <> $3`,
          [session.accountId, projectId, new URL(normalized.href).origin],
        );
      }
      if (input.reference !== undefined && priorImport?.status === 'awaiting_reference') {
        if (priorImport.url !== normalized.href) {
          await poolClient.query('ROLLBACK');
          return conflict('Choose a reference for the repository URL already inspected.', 'repository_reference_url_changed', priorImport.id);
        }
        await poolClient.query(
          `UPDATE repository_imports SET status = 'replaced', updated_at = $2 WHERE id = $1`,
          [priorImport.id, now],
        );
      }

      ({ receipt, workId } = await recordAcceptedRepositoryImport(poolClient, {
        accountId: session.accountId,
        projectId,
        commandId: input.commandId,
        payload,
        url: normalized.href,
        reference: input.reference ?? null,
        private: input.private ?? false,
        now,
      }));
      await poolClient.query('COMMIT');
      shouldQueue = true;
    }
  } catch {
    await poolClient.query('ROLLBACK').catch(() => undefined);
    console.error('Repository import command could not be accepted.');
    return errorResponse('command_not_accepted', 'The repository import command could not be accepted.', 503);
  } finally {
    poolClient.release();
  }

  if (shouldQueue && workId) {
    try {
      await enqueueWork(runtime, workId);
    } catch {
      console.error('Accepted repository import could not be queued.');
      return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
    }
  }
  return jsonResponse(receipt, 202);
}

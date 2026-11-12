import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CreateProjectRequestSchema, type AcceptedReceipt, type ProjectSummary } from '@mentat/contract';
import { authenticatedSession } from '../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ExistingCommand {
  payload: { name: string };
  receipt: AcceptedReceipt;
  work_id: string;
  work_status: string;
  queued_at: Date | null;
}

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const result = await runtimeState.database.pool.query<{
    id: string;
    name: string;
    status: ProjectSummary['status'];
    as_of_seq: number;
  }>(
    `SELECT p.id, p.name, p.status,
            COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = p.id), 0)::int AS as_of_seq
     FROM projects p WHERE p.account_id = $1 ORDER BY p.created_at DESC`,
    [session.accountId],
  );
  const projects: ProjectSummary[] = result.rows.map((row) => ({
    projectId: row.id,
    name: row.name,
    status: row.status,
    asOfSeq: row.as_of_seq,
  }));
  return jsonResponse(projects);
}

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(CreateProjectRequestSchema, input)) {
    return errorResponse('invalid_request', 'Provide a valid commandId and project name.', 400);
  }

  const now = runtimeState.clock.now();
  const projectId = randomUUID();
  const workId = randomUUID();
  const eventId = randomUUID();
  const acceptedAt = now.toISOString();
  const receipt: AcceptedReceipt = {
    status: 'accepted',
    commandId: input.commandId,
    workId,
    projectId,
    seq: 1,
    acceptedAt,
  };
  const initialSnapshot = {
    projectId,
    name: input.name,
    status: 'creating' as const,
    asOfSeq: 1,
    createdAt: acceptedAt,
    updatedAt: acceptedAt,
  };
  const client = await runtimeState.database.pool.connect();
  let effectiveReceipt = receipt;
  let effectiveWorkId: string = workId;
  let shouldQueue = true;

  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE',
      [session.accountId],
    );
    const account = eligibility.rows[0];
    if (!account || account.deactivated_at) {
      await client.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled.', 403);
    }
    if (account.password_change_required) {
      await client.query('ROLLBACK');
      return errorResponse('password_change_required', 'Choose a new password before creating work.', 403);
    }
    const inserted = await client.query(
      `INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
       VALUES ($1, $2, 'create_project', $3::jsonb, $4, $5, 1, $6::jsonb, $7)
       ON CONFLICT (account_id, command_id) DO NOTHING RETURNING command_id`,
      [session.accountId, input.commandId, JSON.stringify({ name: input.name }), projectId, workId, JSON.stringify(receipt), now],
    );

    if (inserted.rowCount === 0) {
      const prior = await client.query<ExistingCommand>(
        `SELECT c.payload, c.receipt, c.work_id,
                w.status AS work_status, w.queued_at
         FROM commands c JOIN work_items w ON w.id = c.work_id
         WHERE c.account_id = $1 AND c.command_id = $2`,
        [session.accountId, input.commandId],
      );
      const previous = prior.rows[0];
      if (!previous) {
        throw new Error('The existing command could not be read.');
      }
      await client.query('COMMIT');
      if (previous.payload.name !== input.name) {
        return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
      }
      effectiveReceipt = previous.receipt;
      effectiveWorkId = previous.work_id;
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
    } else {
      await client.query(
        'INSERT INTO projects (id, account_id, name, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)',
        [projectId, session.accountId, input.name, 'creating', now],
      );
      await client.query(
        `INSERT INTO project_events (project_id, seq, event_id, event_type, occurred_at, caused_by, data)
         VALUES ($1, 1, $2, 'project_creation_accepted', $3, $4, $5::jsonb)`,
        [projectId, eventId, now, input.commandId, JSON.stringify(initialSnapshot)],
      );
      await client.query(
        `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at)
         VALUES ($1, $2, $3, $4, 'create_project', 'accepted', 1, $5)`,
        [workId, session.accountId, input.commandId, projectId, now],
      );
      await client.query('COMMIT');
    }
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Project command acceptance failed:', error);
    return errorResponse('command_not_accepted', 'The project command could not be accepted.', 503);
  } finally {
    client.release();
  }

  if (shouldQueue) {
    try {
      await enqueueWork(runtimeState, effectiveWorkId);
    } catch (error) {
      console.error('Could not enqueue accepted project work:', error);
      return errorResponse('queue_unavailable', 'The command is saved and can be retried with the same commandId.', 503);
    }
  }
  return jsonResponse(effectiveReceipt, 202);
}

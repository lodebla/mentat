import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CreateProjectRequestSchema, type AcceptedReceipt, type ProjectGoal } from '@mentat/contract';
import { authenticatedSession } from '../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../src/lib/http';
import { enqueueWork, getRuntime } from '../../../src/lib/runtime';
import { listProjectSummaries } from '../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

interface ExistingCommand {
  command_type: string;
  payload: {
    topic?: string;
    goal?: {
      expectedKnowledge?: string;
      expectedCapabilities?: string;
    };
  };
  receipt: AcceptedReceipt;
  work_id: string | null;
  work_status: string | null;
  queued_at: Date | null;
}

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const includeArchivedText = new URL(request.url).searchParams.get('includeArchived');
  if (includeArchivedText !== null && includeArchivedText !== 'true' && includeArchivedText !== 'false') {
    return errorResponse('invalid_request', 'includeArchived must be true or false.', 400);
  }
  return jsonResponse(await listProjectSummaries(
    runtimeState.database,
    session.accountId,
    includeArchivedText === 'true',
  ));
}

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(CreateProjectRequestSchema, input)) {
    return errorResponse('invalid_request', 'Provide a valid commandId, topic, and both goal answers.', 400);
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
    refs: { projectId },
    seq: 1,
    acceptedAt,
  };
  const initialSnapshot = {
    projectId,
    topic: input.topic,
    goal: input.goal,
    excludeFromOtherProjectsSearch: false,
    focus: { projectId, activationVersion: 0, activeSessionId: null, sessions: [], availability: [], access: [] },
    status: 'creating' as const,
    asOfSeq: 1,
    createdAt: acceptedAt,
    updatedAt: acceptedAt,
    repositorySource: null,
    repositoryImport: null,
  };
  const client = await runtimeState.database.pool.connect();
  let effectiveReceipt: AcceptedReceipt = receipt;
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
      [session.accountId, input.commandId, JSON.stringify({ topic: input.topic, goal: input.goal }), projectId, workId, JSON.stringify(receipt), now],
    );

    if (inserted.rowCount === 0) {
      const prior = await client.query<ExistingCommand>(
        `SELECT c.command_type, c.payload, c.receipt, c.work_id,
                w.status AS work_status, w.queued_at
         FROM commands c LEFT JOIN work_items w ON w.id = c.work_id
         WHERE c.account_id = $1 AND c.command_id = $2`,
        [session.accountId, input.commandId],
      );
      const previous = prior.rows[0];
      if (!previous) {
        throw new Error('The existing command could not be read.');
      }
      const previousGoal: ProjectGoal | undefined = previous.payload.goal
        && typeof previous.payload.goal.expectedKnowledge === 'string'
        && typeof previous.payload.goal.expectedCapabilities === 'string'
        ? {
            expectedKnowledge: previous.payload.goal.expectedKnowledge,
            expectedCapabilities: previous.payload.goal.expectedCapabilities,
          }
        : undefined;
      if (
        previous.command_type !== 'create_project'
        || previous.payload.topic !== input.topic
        || previousGoal?.expectedKnowledge !== input.goal.expectedKnowledge
        || previousGoal?.expectedCapabilities !== input.goal.expectedCapabilities
      ) {
        return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
      }
      effectiveReceipt = previous.receipt;
      effectiveWorkId = previous.work_id ?? workId;
      shouldQueue = previous.work_status === 'accepted' && previous.queued_at === null;
    } else {
      await client.query(
        'INSERT INTO projects (id, account_id, topic, goal, status, created_at, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6)',
        [projectId, session.accountId, input.topic, JSON.stringify(input.goal), 'creating', now],
      );
      await client.query(
        `INSERT INTO project_events
           (project_id, seq, event_id, schema_version, event_type, occurred_at, caused_by, refs, data)
         VALUES ($1, 1, $2, 1, 'project_creation_accepted', $3, $4, $5::jsonb, $6::jsonb)`,
        [projectId, eventId, now, input.commandId, JSON.stringify({ projectId }), JSON.stringify(initialSnapshot)],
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

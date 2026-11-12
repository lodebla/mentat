import { Value } from '@sinclair/typebox/value';
import {
  ArchiveProjectRequestSchema,
  ProjectArchiveResponseSchema,
  type CompletedReceipt,
  type ProjectArchiveResponse,
  type ProjectGoal,
  type ProjectSnapshot,
} from '@mentat/contract';
import { appendProjectEvent, canonicalJson, readProjectSessionFocus, recordObjectLifecycleTransition } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const commandType = 'archive_project';

interface ProjectRow {
  id: string;
  topic: string;
  goal: ProjectGoal | null;
  status: ProjectSnapshot['status'];
  created_at: Date;
  updated_at: Date;
}

interface ExistingCommand {
  command_type: string;
  payload: Record<string, unknown>;
  project_id: string;
  receipt: unknown;
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(ArchiveProjectRequestSchema, input)) {
    return errorResponse('invalid_request', 'Provide a valid commandId to archive this project.', 400);
  }

  const now = runtimeState.clock.now();
  const client = await runtimeState.database.pool.connect();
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
      return errorResponse('password_change_required', 'Choose a new password before archiving a project.', 403);
    }

    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify([session.accountId, input.commandId])]);
    const projectResult = await client.query<ProjectRow>(
      `SELECT id, topic, goal, status, created_at, updated_at
       FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE`,
      [projectId, session.accountId],
    );
    const project = projectResult.rows[0];
    if (!project) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Project not found.', 404);
    }

    const priorResult = await client.query<ExistingCommand>(
      `SELECT command_type, payload, project_id, receipt
       FROM commands WHERE account_id = $1 AND command_id = $2`,
      [session.accountId, input.commandId],
    );
    const prior = priorResult.rows[0];
    if (prior) {
      await client.query('ROLLBACK');
      if (
        prior.command_type !== commandType
        || prior.project_id !== projectId
        || canonicalJson(prior.payload) !== canonicalJson({})
      ) {
        return errorResponse('command_id_reused', 'This commandId was already used with a different command.', 409);
      }
      if (!Value.Check(ProjectArchiveResponseSchema, prior.receipt)) {
        return errorResponse('archive_unavailable', 'The saved archive receipt is incompatible.', 503);
      }
      return jsonResponse(prior.receipt);
    }

    const transition = await recordObjectLifecycleTransition(client, {
      projectId,
      objectType: 'project',
      objectId: projectId,
      transition: 'archived',
      commandId: input.commandId,
      occurredAt: now,
    });
    if (!transition.record || transition.record.transition !== 'archived') {
      throw new Error('The project archive transition was not recorded.');
    }

    let sequence: number;
    if (transition.changed) {
      const nextSequence = await client.query<{ seq: number }>(
        'SELECT COALESCE(max(seq), 0)::int + 1 AS seq FROM project_events WHERE project_id = $1',
        [projectId],
      );
      sequence = nextSequence.rows[0]?.seq ?? 0;
      const snapshot: ProjectSnapshot = {
        projectId,
        topic: project.topic,
        goal: project.goal,
        status: project.status,
        asOfSeq: sequence,
        focus: await readProjectSessionFocus(client, projectId) as ProjectSnapshot['focus'],
        createdAt: project.created_at.toISOString(),
        updatedAt: project.updated_at.toISOString(),
        archivedAt: transition.record.occurredAt.toISOString(),
      };
      const event = await appendProjectEvent(client, {
        projectId,
        type: 'project_archived',
        now,
        causedBy: input.commandId,
        refs: { projectId },
        data: snapshot,
      });
      if (event.seq !== sequence) throw new Error('The project archive fact sequence changed while locked.');
    } else {
      const latestSequence = await client.query<{ seq: number }>(
        'SELECT COALESCE(max(seq), 0)::int AS seq FROM project_events WHERE project_id = $1',
        [projectId],
      );
      sequence = latestSequence.rows[0]?.seq ?? 0;
    }
    if (sequence < 1) throw new Error('The project archive has no confirmed sequence.');

    const receipt: CompletedReceipt = {
      status: 'completed',
      commandId: input.commandId,
      projectId,
      refs: { projectId },
      seq: sequence,
      completedAt: now.toISOString(),
    };
    const response: ProjectArchiveResponse = {
      receipt,
      lifecycle: {
        projectId,
        objectType: 'project',
        objectId: projectId,
        transition: 'archived',
        occurredAt: transition.record.occurredAt.toISOString(),
      },
      retained: true,
      excludedFromOrdinaryUse: true,
    };
    await client.query(
      `INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, NULL, $6, $7::jsonb, $8)`,
      [session.accountId, input.commandId, commandType, JSON.stringify({}), projectId, sequence, JSON.stringify(response), now],
    );
    await client.query('COMMIT');
    return jsonResponse(response);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Project archive command failed:', error);
    return errorResponse('command_not_accepted', 'The project could not be archived.', 503);
  } finally {
    client.release();
  }
}

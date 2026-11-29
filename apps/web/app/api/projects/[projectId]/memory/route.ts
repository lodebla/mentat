import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * V02: the authorized historical read of memory up to a sequence. For every target and revision it returns the `MemorySnapshot` persisted
 * by the latest event at or before `atSeq`: the decisions of that time, read from persisted facts only (no LLM, no recalculation). A later
 * contestation or revision writes snapshots of its own and never changes this result. A sequence the project has not recorded yet is refused
 * (FIXV02): answering it would label the current memory with a bound that later recalculations can still fill.
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  const atSeqText = new URL(request.url).searchParams.get('atSeq');
  const atSeq = atSeqText === null ? Number.NaN : Number(atSeqText);
  if (!Number.isSafeInteger(atSeq) || atSeq < 0) return errorResponse('invalid_request', 'atSeq must be a non-negative sequence.', 400);
  const owned = await runtimeState.database.pool.query<{ last_seq: number; scheduler_policy_version: string; library_version: string; recall_rule_version: string }>(
    `SELECT (SELECT COALESCE(max(seq), 0) FROM project_events WHERE project_id = projects.id) AS last_seq,
            m.version AS scheduler_policy_version, m.library_version, m.recall_rule_version
     FROM projects JOIN memory_policies m ON m.version = projects.memory_policy_version WHERE projects.id::text = $1 AND projects.account_id = $2`,
    [projectId, session.accountId],
  );
  const project = owned.rows[0];
  if (!project) return errorResponse('not_found', 'Project not found.', 404);
  if (atSeq > Number(project.last_seq)) return errorResponse('invalid_request', 'atSeq is after the last recorded event of the project.', 400);
  const snapshots = await runtimeState.database.pool.query<{ target_id: string; target_revision: string; event_id: string; event_seq: number; memory: unknown; policy: unknown }>(
    `SELECT DISTINCT ON (target_id, target_revision) target_id, target_revision, event_id, event_seq, memory, policy - 'configuration' AS policy
     FROM memory_snapshots WHERE project_id = $1 AND event_seq <= $2
     ORDER BY target_id, target_revision, event_seq DESC, id`,
    [projectId, atSeq],
  );
  return jsonResponse({
    projectId,
    atSeq,
    // V14: the FSRS policy the project's memory is computed with now (the snapshots name the one of their own time).
    currentPolicy: { schedulerPolicyVersion: project.scheduler_policy_version, libraryVersion: project.library_version, recallRuleVersion: project.recall_rule_version },
    memory: snapshots.rows.map((row) => ({ targetId: row.target_id, targetRevision: row.target_revision, eventId: row.event_id, eventSeq: Number(row.event_seq), memory: row.memory, policy: row.policy })),
  });
}

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { ExerciseAnswer } from '@mentat/contract';
import type { AttemptClass, CostProvenance, CriterionResult, ExerciseItem, ExerciseScoringOutcome } from '@mentat/engine';
import { appendProjectEvent, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { isProjectArchived } from './object-lifecycle';

export interface OpenContestationReply {
  status: 'pending' | 'running' | 'held';
  id: string;
  exercise_id: string;
  project_id: string;
  account_id: string;
  session_id: string | null;
}

type SavedCase = {
  item: ExerciseItem;
  answer: ExerciseAnswer;
  verdict: { outcome: ExerciseScoringOutcome; criteria: CriterionResult[]; detail: unknown };
  reason: string;
  unrequestedCriterionIds?: readonly string[];
};

export interface ContestationReplyResult {
  readonly message: string | null;
  readonly callStatus: AttemptClass;
  readonly tokenUsage: Record<string, number> | null;
  readonly costUsd: number | null;
  readonly costProvenance: CostProvenance;
}

export async function queueContestationReply(client: PoolClient, contestationId: string, attempt: number): Promise<void> {
  await client.query(
    `INSERT INTO exercise_contestation_replies (id, contestation_id, attempt, status) VALUES ($1, $2, $3, 'pending')`,
    [randomUUID(), contestationId, attempt],
  );
}

/** Invalidation only. No copy of the doubt, the Tutor's answer or the grade in this event. */
function notify(client: PoolClient, reply: Pick<OpenContestationReply, 'project_id' | 'exercise_id' | 'session_id'>, now: Date, causedBy?: string) {
  const refs = { exerciseId: reply.exercise_id };
  return appendProjectEvent(client, {
    projectId: reply.project_id, sessionId: reply.session_id, type: 'exercise_contestation_reply_updated', refs, data: refs, now, causedBy: causedBy ?? null,
  });
}

export function retryContestationReply(pool: Pool, input: {
  accountId: string; projectId: string; commandId: string; exerciseId: string; replyId: string; now: Date;
}): Promise<CommandOutcome> {
  const payload = { exerciseId: input.exerciseId, replyId: input.replyId };
  return runCommand(pool, { ...input, commandType: 'retry_contestation_reply', payload }, async (scope) => {
    const latest = (await scope.client.query<Pick<OpenContestationReply, 'project_id' | 'exercise_id' | 'session_id' | 'id'> & { contestation_id: string; attempt: number; status: string }>(
      `SELECT r.id, r.contestation_id, r.attempt, r.status, c.project_id, c.exercise_id, x.session_id
       FROM evidence_contestations c JOIN exercise_contestation_replies r ON r.contestation_id = c.event_id
       JOIN exercise_administrations x ON x.id = c.exercise_id
       WHERE c.project_id = $1 AND c.exercise_id = $2 AND x.account_id = $3 ORDER BY r.attempt DESC LIMIT 1`,
      [input.projectId, input.exerciseId, input.accountId],
    )).rows[0];
    if (!latest) return { kind: 'not_found' };
    if (latest.id !== input.replyId || latest.status !== 'failed') {
      return { kind: 'conflict', conflictType: 'reply_not_retryable', factId: input.exerciseId, message: 'Only the last failed reply can be retried.' };
    }
    await queueContestationReply(scope.client, latest.contestation_id, latest.attempt + 1);
    const { seq } = await notify(scope.client, latest, input.now, input.commandId);
    const receipt = completedReceipt(input, { exerciseId: input.exerciseId }, seq);
    await storeCommand(scope, receipt, seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

export async function openContestationReplies(pool: Pool, accountId?: string, exerciseId?: string): Promise<OpenContestationReply[]> {
  return (await pool.query<OpenContestationReply>(
    `SELECT r.id, r.status, c.exercise_id, c.project_id, x.account_id, x.session_id
     FROM exercise_contestation_replies r JOIN evidence_contestations c ON c.event_id = r.contestation_id
     JOIN exercise_administrations x ON x.id = c.exercise_id JOIN accounts a ON a.id = x.account_id
     WHERE a.deactivated_at IS NULL AND NOT a.password_change_required AND r.status IN ('pending', 'running', 'held') AND ($1::uuid IS NULL OR x.account_id = $1) AND ($2::uuid IS NULL OR x.id = $2)`,
    [accountId, exerciseId],
  )).rows;
}

/** The caller owns an advisory lock for this attempt across the provider call. The account and project locks are short. */
export async function advanceContestationReply(pool: Pool, reply: OpenContestationReply, now: Date, step:
  | { kind: 'start'; modelConfigId: string | null }
  | { kind: 'finish'; result: ContestationReplyResult },
): Promise<SavedCase | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = (await client.query<{ active: boolean }>(
      'SELECT deactivated_at IS NULL AND NOT password_change_required AS active FROM accounts WHERE id = $1 FOR SHARE', [reply.account_id],
    )).rows[0];
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [reply.project_id, reply.account_id]);
    if (!account || !project.rowCount) { await client.query('ROLLBACK'); return null; }
    const archived = await isProjectArchived(client, reply.project_id);
    const publish = account.active && !archived;
    if (step.kind === 'start') {
      if (!publish) { await client.query('ROLLBACK'); return null; }
      if (reply.status === 'held') {
        const released = await client.query(
          `UPDATE exercise_contestation_replies SET status = 'answered' WHERE id = $1 AND status = 'held'`, [reply.id],
        );
        if (released.rowCount) await notify(client, reply, now);
        await client.query('COMMIT');
        return null;
      }
      if (step.modelConfigId) {
        const claim = await client.query<{ case_record: SavedCase }>(
          `UPDATE exercise_contestation_replies r SET status = 'running', model_config_id = $2, started_at = $3, call_status = 'sending'
           FROM evidence_contestations c WHERE r.id = $1 AND r.contestation_id = c.event_id AND c.exercise_id = $4 AND r.status = 'pending'
           RETURNING c.case_record`, [reply.id, step.modelConfigId, now, reply.exercise_id],
        );
        if (claim.rows[0]) {
          await client.query('COMMIT');
          return claim.rows[0].case_record;
        }
      }
      // A running attempt with no owner may already have reached the provider. Never send it again on recovery.
      const stopped = await client.query(
        `UPDATE exercise_contestation_replies SET status = 'failed',
           call_status = CASE WHEN status = 'running' THEN 'uncertain' END,
           cost_provenance = CASE WHEN status = 'running' THEN 'unknown' END
         WHERE id = $1 AND status IN ('pending', 'running')`, [reply.id],
      );
      if (stopped.rowCount) await notify(client, reply, now);
    } else {
      const { result } = step;
      const message = archived ? null : result.message;
      // Archiving closes the attempt. Its eventual cost still belongs to it, never to a later retry.
      const settled = await client.query(
        `UPDATE exercise_contestation_replies SET status = CASE WHEN status = 'running' AND $2::text IS NOT NULL
             THEN CASE WHEN $7::boolean THEN 'answered' ELSE 'held' END ELSE 'failed' END,
           message = CASE WHEN status = 'running' THEN $2::text END, call_status = $3, token_usage = $4, cost_usd = $5, cost_provenance = $6
         WHERE id = $1 AND call_status = 'sending'`,
        [reply.id, message, result.callStatus, result.tokenUsage, result.costUsd, result.costProvenance, account.active],
      );
      if (settled.rowCount && publish) await notify(client, reply, now);
    }
    await client.query('COMMIT');
    return null;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

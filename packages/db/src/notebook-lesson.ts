import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { lessonTextProblem, samePassage, type NotebookLessonRequest } from '@mentat/contract';
import { notebookQuote } from './notebook';
import { isProjectArchived } from './object-lifecycle';
import { exerciseInFlight } from './tutor-conversation';

export async function lessonProject(db: Pool | PoolClient, accountId: string, projectId: string) {
  const result = await db.query<{ activation_version: number; session_id: string | null }>(
    `SELECT p.activation_version, s.id AS session_id FROM projects p
     JOIN accounts a ON a.id=p.account_id LEFT JOIN learning_sessions s ON s.project_id=p.id AND s.status='active'
     WHERE p.id=$1 AND p.account_id=$2 AND a.deactivated_at IS NULL AND NOT a.password_change_required`, [projectId, accountId]);
  if (!result.rows[0] || await isProjectArchived(db, projectId)) return null;
  return result.rows[0];
}

/** Recheck the version, not the position of a similar sentence in a new copy. No project lock during generation. */
export async function lessonContext(db: PoolClient, accountId: string, projectId: string, request: NotebookLessonRequest) {
  const project = await lessonProject(db, accountId, projectId);
  if (!project || request.expectedActivationVersion !== project.activation_version || await exerciseInFlight(db, projectId, project.session_id)) return 'lesson_context';
  const versions = await db.query<{ id: string; version: number }>(
    'SELECT id, version FROM notebook_sources WHERE project_id=$1 AND id=ANY($2::uuid[])', [projectId, request.passages.map(p => p.sourceId)]);
  if (request.passages.some(p => !versions.rows.some(s => s.id === p.sourceId.toLowerCase() && s.version === p.version))) return 'lesson_source';
  return null;
}

export async function lessonQuotes(client: PoolClient, projectId: string, { passages }: NotebookLessonRequest): Promise<string[] | null> {
  const quotes: string[] = [];
  for (const [i, passage] of passages.entries()) {
    if (passage.version > 2147483647 || passages.some((other, j) => j < i && samePassage(other, passage))) return null;
    const quote = await notebookQuote(client, projectId, passage);
    if (!quote || lessonTextProblem(quote)) return null;
    quotes.push(quote);
  }
  return quotes;
}

const INTERRUPTED = `UPDATE provider_attempts SET status='uncertain', attempt_class='uncertain', completed_at=$1
  WHERE status='sending' AND notebook_project_id IS NOT NULL`;

/** A second web process may still own the call. Never recover its live attempts or resend an interrupted lesson. */
export async function recoverLessonAttempts(pool: Pool, now: Date) {
  await pool.query(`${INTERRUPTED} AND pg_try_advisory_xact_lock(hashtextextended('notebook-lesson:' || notebook_project_id::text, 0))`, [now]);
}

/** The caller owns the per-project advisory lock. Commit the claim before sending: even an interrupted call is never replayed. */
export async function claimLessonAttempt(pool: Pool, projectId: string, requestId: string, modelConfigId: string, now: Date) {
  await pool.query(`${INTERRUPTED} AND notebook_project_id=$2`, [now, projectId]);
  const id = randomUUID();
  const result = await pool.query(
    `INSERT INTO provider_attempts (id, notebook_project_id, notebook_request_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance)
     SELECT $1, p.id, $3, $1, $1, $4, 'tutor', 1, 'sending', $5, 'unknown' FROM projects p WHERE p.id=$2
     ON CONFLICT DO NOTHING`, [id, projectId, requestId, modelConfigId, now]);
  return result.rowCount ? id : null;
}

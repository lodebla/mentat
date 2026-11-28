import type { Pool } from 'pg';
import { TECHNICAL_RETENTION_MS } from '@mentat/engine';

/**
 * The one rule of «expired technical content» of an invocation (`alias` names a `provider_attempts` row, `cutoff` the SQL parameter of
 * `now - 90 days`): ended at or before the cutoff and its owner concluded, or detached. The retention clears exactly these rows, and every
 * reading that says `expired` (operations view, Tutor trace) asks the same question, so it never announces as gone what is still kept or
 * the reverse.
 */
export function technicalContentExpired(alias: string, cutoff: string): string {
  const a = alias;
  return `((${a}.completed_at <= ${cutoff} OR ${a}.detached_at IS NOT NULL)
       -- I23: a detached attempt (a reset of a test project) has no owner left to wait for: anything in it goes at once.
       AND (${a}.detached_at IS NOT NULL OR (${a}.verification_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM model_verifications v WHERE v.id = ${a}.verification_id
           AND v.status NOT IN ('queued', 'running')
       )) OR (${a}.evaluation_run_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM exercise_evaluation_runs r WHERE r.id = ${a}.evaluation_run_id
           AND r.status IN ('evaluated', 'error')
       )) OR (${a}.performance_proposal_work_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM performance_proposal_runs r WHERE r.work_id = ${a}.performance_proposal_work_id
           AND r.completed_at IS NOT NULL
       )) OR (${a}.roadmap_generation_work_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM roadmap_generation_runs r WHERE r.work_id = ${a}.roadmap_generation_work_id
           AND r.completed_at IS NOT NULL
       )) OR (${a}.exercise_preparation_work_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM exercise_preparations p WHERE p.work_id = ${a}.exercise_preparation_work_id
           AND p.completed_at IS NOT NULL
       )) OR (${a}.artifact_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM static_artifacts s WHERE s.id = ${a}.artifact_id
           AND s.status IN ('ready', 'fallback')
       )) OR (${a}.tutor_turn_id IS NOT NULL AND EXISTS (
         SELECT 1 FROM tutor_turns t WHERE t.id = ${a}.tutor_turn_id
           AND t.status IN ('completed', 'failed')
       ))))`;
}

/** Remove expiring technical content (raw outputs, the Tutor's turn trace of I21), never product facts or invocation measurements. */
export async function applyTechnicalRetention(pool: Pool, now: Date): Promise<{ expiredAttempts: number }> {
  const cutoff = new Date(now.getTime() - TECHNICAL_RETENTION_MS);
  const result = await pool.query(
    `UPDATE provider_attempts a
     SET raw_output = NULL, partial_text = NULL, partial_text_at = NULL, trace = NULL,
         error_message = NULL, request_capabilities = NULL, roadmap_validation_issues = NULL
     WHERE (a.raw_output IS NOT NULL OR a.partial_text IS NOT NULL OR a.partial_text_at IS NOT NULL OR a.trace IS NOT NULL
            OR a.error_message IS NOT NULL OR a.request_capabilities IS NOT NULL OR a.roadmap_validation_issues IS NOT NULL)
       AND ${technicalContentExpired('a', '$1')}`,
    [cutoff],
  );
  return { expiredAttempts: result.rowCount ?? 0 };
}

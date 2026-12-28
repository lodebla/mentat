import type { Pool, PoolClient } from 'pg';
import { recentErrors, type RecentError } from '@mentat/engine';
import { RECENT_EVIDENCE_LIMIT, type NodeEvidenceRow } from './tutor-context';

export async function readNodeEvidence(
  db: Pool | PoolClient, projectId: string, accountId: string, targets: readonly { id: string; revision: string }[],
  referenceId?: string,
) {
  const revisions = Object.fromEntries(targets.map(({ id, revision }) => [id, revision]));
  const { rows } = await db.query<NodeEvidenceRow & { referencePrompt: string | null }>(
    `WITH ranked_with_contested AS (
       SELECT e.id, e.target_id, row_number() OVER (
         ORDER BY e.answered_at DESC, COALESCE(answer.seq, w.completed_seq, 0) DESC, e.content_seq DESC
       ) AS recency
       FROM exercise_evidences e JOIN exercise_administrations a ON a.id=e.exercise_id
       LEFT JOIN project_events answer ON answer.event_id=a.answer_event_id
       LEFT JOIN exercise_evaluation_runs er ON er.id=e.evaluation_run_id
       LEFT JOIN work_items w ON w.id=er.work_id
       WHERE e.project_id=$1 AND e.account_id=$2 AND e.target_revision=($3::jsonb ->> e.target_id)
         AND ($5::uuid IS NULL OR EXISTS (
           SELECT 1 FROM project_roadmaps WHERE project_id=$1 AND status='approved' AND proposal->'targets' @> $6::jsonb
         ))
     ), recent_targets AS (
       SELECT DISTINCT target_id FROM ranked_with_contested WHERE recency <= $4
     ), attempts AS (
       SELECT e.*, a.item, a.answer, o.recency, c.evidence_id IS NOT NULL AS contested,
         c.evidence_id IS NULL AND NOT e.after_clarification AND ar.kind IS DISTINCT FROM 'pretest'
         AND a.item->>'type'='open_short' AND a.answer->>'kind'='answer'
         AND e.detail->'flags'='[]'::jsonb AND jsonb_typeof(e.detail->'misconceptions')='array' AS reviewable
       FROM ranked_with_contested o JOIN recent_targets h USING (target_id)
       JOIN exercise_evidences e ON e.id=o.id JOIN exercise_administrations a ON a.id=e.exercise_id
       LEFT JOIN assessment_runs ar ON ar.id=a.assessment_run_id
       LEFT JOIN evidence_contestations c ON c.evidence_id=e.id
     )
     SELECT id, target_id AS "targetId", target_revision AS "targetRevision", (item->>'level')::integer AS level, outcome, answered_at,
       CASE WHEN reviewable THEN jsonb_build_object('rubric',item#>'{evaluation,criteria}',
         'criteria',criteria, 'misconceptions',detail->'misconceptions') END AS review,
       CASE WHEN id=$5::uuid AND reviewable THEN item->>'prompt' END AS "referencePrompt",
       CASE WHEN $5::uuid IS NULL AND recency <= $4 AND NOT contested THEN json_build_object('item',item, 'answer',answer,
         'criteria',criteria, 'detail',detail, 'reviewerVersion',reviewer_version, 'engineVersion',engine_version,
         'closedScorerVersion',closed_scorer_version) END AS recent
     FROM attempts WHERE recency <= $4 OR reviewable ORDER BY recency`,
    [projectId, accountId, revisions, RECENT_EVIDENCE_LIMIT, referenceId, referenceId ? JSON.stringify(targets) : null],
  );
  return rows;
}

export type Comparison = Exclude<RecentError, { kind: 'observed' }>;

export async function readConfirmedComparison(
  client: PoolClient, projectId: string, accountId: string, revision: string, comparison: Comparison,
) {
  const referenceId = comparison.kind === 'after_success' ? comparison.metEvidenceId : comparison.previousEvidenceId;
  const rows = await readNodeEvidence(client, projectId, accountId, [{ id: comparison.targetId, revision }], referenceId);
  const current = rows[0];
  if (current?.id !== comparison.evidenceId) return 'superseded';
  const confirmed = recentErrors(rows, 1)[0];
  if (confirmed?.kind !== comparison.kind || confirmed.previousEvidenceId !== comparison.previousEvidenceId
    || (confirmed.kind === 'after_success' && confirmed.metEvidenceId !== referenceId)) return 'changed';
  const point = current.review!.rubric.find((r) => r.id === confirmed.criterionId)!.text;
  const prompt = rows.find((row) => row.id === referenceId)!.referencePrompt!;
  return { point, prompt };
}

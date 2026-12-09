import type { Pool } from 'pg';

/** How far the roadmap generation in progress has come: what the waiting learner is told, never a result. */
export interface RoadmapProgress {
  /** Seconds since the generation was accepted; null when no generation is in progress. */
  readonly elapsedSeconds: number | null;
  /** Drafts the deterministic checks refused so far: each one is written again. */
  readonly discarded: number;
  /** Files and folders of the repository read so far. */
  readonly reads: number;
  /** The check codes of the latest refused draft. */
  readonly issueCodes: readonly string[];
}

/** The progress of the roadmap generation of one project of the account, as of `now`; null when the project is not the account's. */
export async function readRoadmapProgress(pool: Pool, input: { accountId: string; projectId: string; now: Date }): Promise<RoadmapProgress | null> {
  const result = await pool.query<{ started_at: Date | null; discarded: number; reads: number; issue_codes: string[] }>(
    `SELECT w.accepted_at AS started_at,
            (SELECT count(*)::int FROM provider_attempts a WHERE a.roadmap_generation_work_id = w.id AND a.validation = 'refused') AS discarded,
            (SELECT count(*)::int FROM provider_attempts a WHERE a.roadmap_generation_work_id = w.id AND jsonb_typeof(a.raw_output) = 'object' AND a.raw_output ? 'repositoryRead') AS reads,
            COALESCE((SELECT ARRAY(SELECT DISTINCT issue->>'code' FROM jsonb_array_elements(a.roadmap_validation_issues) issue WHERE issue->>'code' IS NOT NULL)
              FROM provider_attempts a
              WHERE a.roadmap_generation_work_id = w.id AND a.validation = 'refused' AND jsonb_typeof(a.roadmap_validation_issues) = 'array'
              ORDER BY a.attempt_number DESC LIMIT 1), ARRAY[]::text[]) AS issue_codes
     FROM projects p
     LEFT JOIN project_roadmaps r ON r.project_id = p.id AND r.status = 'pending'
     LEFT JOIN work_items w ON w.id = r.current_work_id
     WHERE p.id = $1 AND p.account_id = $2`,
    [input.projectId, input.accountId],
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    elapsedSeconds: row.started_at ? Math.max(0, Math.floor((input.now.getTime() - row.started_at.getTime()) / 1_000)) : null,
    discarded: row.discarded, reads: row.reads, issueCodes: row.issue_codes,
  };
}

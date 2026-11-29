import type { Pool, PoolClient } from 'pg';
import type { EloRatingState } from '@mentat/engine';

/**
 * Current rating state of a target and level: the latest fact, whatever its answer or administration order. A fact is either the update an
 * evaluation applied or the recalculation a contestation made (E16); both carry the project event sequence they were applied at.
 */
export async function readCurrentEloState(
  client: Pool | PoolClient,
  input: { readonly projectId: string; readonly targetId: string; readonly targetRevision: string; readonly level: number },
): Promise<EloRatingState | undefined> {
  const result = await client.query<{ state: EloRatingState }>(
    `SELECT state FROM (
       SELECT elo_update->'state' AS state, COALESCE(elo_applied_seq, -1) AS seq, id::text AS tie FROM exercise_administrations
       WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND item->>'level' = $4
         AND elo_update IS NOT NULL AND elo_update->'state' IS NOT NULL AND elo_update->'state' <> 'null'::jsonb
       UNION ALL
       SELECT state, seq, id::text AS tie FROM elo_recalculations
       WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND level = $4::int
     ) facts ORDER BY seq DESC, tie DESC LIMIT 1`,
    [input.projectId, input.targetId, input.targetRevision, String(input.level)],
  );
  return result.rows[0]?.state ?? undefined;
}

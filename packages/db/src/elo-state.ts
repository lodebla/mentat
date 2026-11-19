import type { PoolClient } from 'pg';
import type { EloRatingState } from '@mentat/engine';

/** Current rating state of a target and level: the update applied last, whatever its answer or administration order. */
export async function readCurrentEloState(
  client: PoolClient,
  input: { readonly projectId: string; readonly targetId: string; readonly targetRevision: string; readonly level: number },
): Promise<EloRatingState | undefined> {
  const result = await client.query<{ elo_update: { state: EloRatingState | null } }>(
    `SELECT elo_update FROM exercise_administrations
     WHERE project_id = $1 AND target_id = $2 AND target_revision = $3 AND item->>'level' = $4
       AND elo_update IS NOT NULL AND elo_update->'state' IS NOT NULL AND elo_update->'state' <> 'null'::jsonb
     ORDER BY elo_applied_seq DESC NULLS LAST, id DESC LIMIT 1`,
    [input.projectId, input.targetId, input.targetRevision, String(input.level)],
  );
  return result.rows[0]?.elo_update.state ?? undefined;
}

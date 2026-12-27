import type { Pool, PoolClient } from 'pg';
import type { CommandOutcome } from './assessment';

export function practiceShowable(w: string, p: string): string {
  return `(EXISTS (SELECT 1 FROM project_roadmaps r, jsonb_array_elements(r.proposal->'targets') t
      WHERE r.project_id = ${p}.project_id AND r.status = 'approved' AND t->>'id' = ${p}.target_id AND t->>'revision' = ${p}.target_revision)
    AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements x WHERE x.project_id = ${p}.project_id AND x.item_id = ${p}.item_id)
    AND NOT EXISTS (SELECT 1 FROM target_reviews tr WHERE tr.project_id = ${p}.project_id AND tr.target_id = ${p}.target_id AND tr.target_revision = ${p}.target_revision AND tr.level = ${p}.level)
    AND (NOT ${w}.targeted OR NOT EXISTS (SELECT 1 FROM tutor_node_changes c WHERE c.session_id = ${w}.session_id
      AND c.seq > COALESCE((SELECT max(e.seq) FROM project_events e WHERE e.project_id = ${w}.project_id AND e.refs->>'turnId' = ${w}.turn_id::text), 0))))`;
}

export async function practiceConflict(client: Pool | PoolClient, sessionId: string, includeOffers: boolean): Promise<Extract<CommandOutcome, { kind: 'conflict' }> | undefined> {
  const open = await client.query<{ id: string }>(
    `SELECT w.id FROM waiting_practices w JOIN exercise_preparations p ON p.work_id = w.work_id
     WHERE w.session_id = $1 AND w.status = 'open' AND (w.targeted OR $2) AND ${practiceShowable('w', 'p')}`, [sessionId, includeOffers]);
  const question = open.rows[0];
  if (question) return { kind: 'conflict', conflictType: 'waiting_practice_open', factId: question.id, message: 'Hai una domanda di allenamento aperta: rispondi o saltala prima della prova.' };
}

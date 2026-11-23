import type { Pool, PoolClient } from 'pg';
import { summariseProjectCosts, type CallTokens, type CostAccessMode, type CostProvenance, type ProjectCosts, type RecordedCall } from '@mentat/engine';

interface CallRow {
  call_id: string;
  session_id: string | null;
  role: RecordedCall['role'];
  model: string | null;
  pi_ai_version: string | null;
  access_mode: CostAccessMode | null;
  status: string;
  cost_provenance: CostProvenance | null;
  cost_usd: string | null;
  token_usage: Record<string, unknown> | null;
  started_at: Date;
}

/** Only the counts the provider returned, as the four the reading keeps apart; reasoning is already part of the output. */
function tokensOf(usage: Record<string, unknown> | null): CallTokens | null {
  if (!usage) return null;
  const count = (key: string): number | undefined => typeof usage[key] === 'number' && Number.isFinite(usage[key]) ? usage[key] : undefined;
  const tokens: CallTokens = {
    ...(count('input') === undefined ? {} : { input: count('input')! }),
    ...(count('output') === undefined ? {} : { output: count('output')! }),
    ...(count('cacheRead') === undefined ? {} : { cacheRead: count('cacheRead')! }),
    ...(count('cacheWrite') === undefined ? {} : { cacheWrite: count('cacheWrite')! }),
  };
  return Object.keys(tokens).length === 0 ? null : tokens;
}

/**
 * Every call of the project's own sessions and of the project outside them, as recorded. The owner of a call decides its session: the Tutor turn, the artifact,
 * the administration whose answer was evaluated, the session of a continuity or compaction summary. The preparation of the pool, the roadmap and the performance
 * proposals belong to the project only. Model verifications belong to the instance, not to a project, and a summary attempt that never reached a provider
 * (`unavailable`) is not a call.
 */
const CALLS = `
  SELECT a.id AS call_id, owner.session_id, a.role, mc.model, mc.pi_ai_version, mc.access_mode, a.status, a.cost_provenance, a.cost_usd::text AS cost_usd, a.token_usage, a.started_at
  FROM provider_attempts a
  JOIN LATERAL (
    SELECT t.session_id, t.project_id FROM tutor_turns t WHERE t.id = a.tutor_turn_id
    UNION ALL SELECT s.session_id, s.project_id FROM static_artifacts s WHERE s.id = a.artifact_id
    UNION ALL SELECT x.session_id, x.project_id FROM exercise_evaluation_runs r JOIN exercise_administrations x ON x.id = r.exercise_id WHERE r.id = a.evaluation_run_id
    UNION ALL SELECT NULL::uuid, p.project_id FROM exercise_preparations p WHERE p.work_id = a.exercise_preparation_work_id
    UNION ALL SELECT NULL::uuid, g.project_id FROM roadmap_generation_runs g WHERE g.work_id = a.roadmap_generation_work_id
    UNION ALL SELECT NULL::uuid, q.project_id FROM performance_proposal_runs q WHERE q.work_id = a.performance_proposal_work_id
  ) owner ON true
  LEFT JOIN model_configurations mc ON mc.model_config_id = a.model_config_id
  WHERE owner.project_id = $1
  UNION ALL
  SELECT c.id, c.session_id, 'continuity_summary', mc.model, mc.pi_ai_version, mc.access_mode,
         CASE WHEN c.outcome <> 'failed' THEN 'received' WHEN c.cost_provenance = 'not_executed' THEN 'rejected' ELSE 'failed' END, c.cost_provenance, c.cost_usd::text, c.token_usage, c.started_at
  FROM context_summary_attempts c
  LEFT JOIN model_configurations mc ON mc.model_config_id = c.model_config_id
  WHERE c.project_id = $1 AND c.outcome <> 'unavailable'
    -- A summary of a session is read with its session. The attempts written before the session was recorded (I09) say only «a session», never which one, and the old schema does not
    -- allow an exact backfill: they are neither costs outside the sessions nor costs that outlive the erasure of their session, so they are not read at all.
    AND (c.kind = 'chat' OR c.session_id IS NOT NULL)
  ORDER BY started_at, call_id`;

/**
 * What the owner's sessions consumed, per role, with the provenance of every call (I09). Read from one snapshot, like the other personal readings; `null` when
 * the project is not the account's.
 */
export async function readProjectCosts(pool: Pool, input: { accountId: string; projectId: string }): Promise<ProjectCosts | null> {
  const client = await pool.connect();
  try {
    await client.query('ROLLBACK');
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    return await readInSnapshot(client, input);
  } finally {
    await client.query('ROLLBACK').catch(() => undefined);
    client.release();
  }
}

async function readInSnapshot(client: PoolClient, input: { accountId: string; projectId: string }): Promise<ProjectCosts | null> {
  const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2', [input.projectId, input.accountId]);
  if (project.rowCount === 0) return null;
  const rows = await client.query<CallRow>(CALLS, [input.projectId]);
  return summariseProjectCosts(rows.rows.map((row): RecordedCall => ({
    callId: row.call_id, sessionId: row.session_id, role: row.role, model: row.model, piAiVersion: row.pi_ai_version, accessMode: row.access_mode, status: row.status,
    provenance: row.cost_provenance, usd: row.cost_usd === null ? null : Number(row.cost_usd), tokens: tokensOf(row.token_usage), startedAt: row.started_at.toISOString(),
  })));
}

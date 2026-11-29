import type { Pool } from 'pg';
import { costOfRecordedCall } from '@mentat/engine';
import type { PreparationCheck, PreparationInvocation, PreparationTrace, TesterPreparationsView } from '@mentat/contract';
import { inTesterSnapshot } from './tester-elo';

export type TesterPreparationsOutcome = { kind: 'ok'; view: TesterPreparationsView } | { kind: 'forbidden' } | { kind: 'not_found' };

interface PreparationRow {
  work_id: string; target_id: string; target_revision: string; level: 1 | 2 | 3; priority: 'interactive' | 'background'; difficulty_band: PreparationTrace['requestedBand'];
  status: PreparationTrace['status']; item_id: string | null; replaces_item_id: string | null; retry_of_work_id: string | null; policy_version: string;
  accepted_at: Date; completed_at: Date | null; failure: string | null; answered: boolean;
  draft: unknown; initial_checks: StoredChecks | null; solver_input: unknown; solver_feedback: unknown; decision: StoredDecision | null; final_item: unknown; final_checks: StoredChecks | null;
}
interface StoredChecks { valid?: boolean; errors?: string[]; artifactFailures?: string[]; matchesRequest?: boolean; matchesDraft?: boolean }
interface StoredDecision { decision?: unknown; rationale?: unknown; unresolvedSubstantialIssue?: unknown }
interface InvocationRow {
  id: string; work_id: string; attempt_number: number; role: string; provider: string | null; model: string | null; model_config_id: string; prompt_version: string | null;
  pi_ai_version: string | null; status: PreparationInvocation['status']; cause: string | null; unavailability: string | null; validation: PreparationInvocation['validation'];
  started_at: Date; duration_ms: number | null; cost_usd: string | null; cost_provenance: PreparationInvocation['cost']['provenance'] | null; simulated: boolean;
}

/** The checks as stored hold the validated item when valid: only the verdict, the messages of the code and the counts cross the boundary. */
function checkOf(stored: StoredChecks | null, matches: 'matchesRequest' | 'matchesDraft'): PreparationCheck | null {
  if (!stored) return null;
  return { valid: stored.valid === true, errors: stored.errors ?? [], matches: stored[matches] ?? null, artifactFailures: stored.artifactFailures?.length ?? 0 };
}

/**
 * E21: the trace of every preparation of the project's pool (spec Esercizi, «Traccia di preparazione»), read from what the worker stored, in one snapshot, for the
 * owner with the tester view enabled and on. The texts that carry the solution and the criteria (draft, solver's input and feedback, rationale, final version) are
 * returned only once an administration of the item has been evaluated (an evidence exists: the product shows the solution only then, «soluzione solo in
 * `evaluated`»); an answer whose evaluation failed keeps them hidden. Before, the trace is structure: steps, checks, versions, costs, reason.
 */
export async function readTesterPreparations(pool: Pool, accountId: string, projectId: string): Promise<TesterPreparationsOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterPreparationsView> => {
    const rows = (await client.query<PreparationRow>(
      `SELECT ep.work_id, ep.target_id, ep.target_revision, ep.level, ep.priority, ep.difficulty_band, ep.status, ep.item_id, ep.replaces_item_id, ep.retry_of_work_id,
              ep.policy_version, w.accepted_at, ep.completed_at, ep.failure, ep.draft, ep.initial_checks, ep.solver_input, ep.solver_feedback, ep.decision, ep.final_item, ep.final_checks,
              (ep.status = 'admitted' AND EXISTS (SELECT 1 FROM exercise_administrations x JOIN exercise_evidences e ON e.exercise_id = x.id
                WHERE x.project_id = ep.project_id AND x.item->>'itemId' = ep.item_id)) AS answered
       FROM exercise_preparations ep JOIN work_items w ON w.id = ep.work_id WHERE ep.project_id = $1 ORDER BY w.accepted_seq`, [projectId])).rows;
    const invocations = (await client.query<InvocationRow>(
      `SELECT a.id, a.exercise_preparation_work_id AS work_id, a.attempt_number, a.role, mc.provider, mc.model, a.model_config_id, mc.prompt_version, mc.pi_ai_version, a.status, a.cause,
              a.unavailability, a.validation, a.started_at, a.duration_ms, a.cost_usd::text AS cost_usd, a.cost_provenance, a.simulation_id IS NOT NULL AS simulated
       FROM provider_attempts a JOIN exercise_preparations ep ON ep.work_id = a.exercise_preparation_work_id LEFT JOIN model_configurations mc ON mc.model_config_id = a.model_config_id
       WHERE ep.project_id = $1 ORDER BY a.exercise_preparation_work_id, a.attempt_number`, [projectId])).rows;
    const invocationsOf = new Map<string, PreparationInvocation[]>();
    for (const row of invocations) {
      const cost = costOfRecordedCall({ status: row.status, provenance: row.cost_provenance, usd: row.cost_usd === null ? null : Number(row.cost_usd) });
      invocationsOf.set(row.work_id, [...(invocationsOf.get(row.work_id) ?? []), {
        providerAttemptId: row.id, attemptNumber: row.attempt_number, role: row.role, provider: row.provider, model: row.model, modelConfigId: row.model_config_id,
        promptVersion: row.prompt_version, piAiVersion: row.pi_ai_version, status: row.status, cause: row.cause, unavailability: row.unavailability, validation: row.validation,
        startedAt: row.started_at.toISOString(), durationMs: row.duration_ms, cost, ...(row.simulated ? { simulated: true as const } : {}),
      }]);
    }
    const preparations = rows.map((row): PreparationTrace => {
      const calls = invocationsOf.get(row.work_id) ?? [];
      const known = calls.filter(({ cost }) => cost.usd !== null);
      const decision = row.decision && typeof row.decision.decision === 'string'
        ? { decision: row.decision.decision, unresolvedSubstantialIssue: row.decision.unresolvedSubstantialIssue === true, ...(row.answered && typeof row.decision.rationale === 'string' ? { rationale: row.decision.rationale } : {}) }
        : null;
      return {
        workId: row.work_id, targetId: row.target_id, targetRevision: row.target_revision, level: row.level, priority: row.priority, requestedBand: row.difficulty_band,
        status: row.status, itemId: row.item_id, ...(row.replaces_item_id ? { replacesItemId: row.replaces_item_id } : {}), ...(row.retry_of_work_id ? { retryOfWorkId: row.retry_of_work_id } : {}),
        // A held replacement keeps the generator's rationale as its failure: here it is a code, like the other texts that stay hidden.
        policyVersion: row.policy_version, requestedAt: row.accepted_at.toISOString(), completedAt: row.completed_at?.toISOString() ?? null, failure: row.status === 'hold' ? 'generator_hold' : row.failure,
        content: row.answered ? 'available' : 'hidden_until_answer',
        checks: { initial: checkOf(row.initial_checks, 'matchesRequest'), final: checkOf(row.final_checks, 'matchesDraft') },
        decision, invocations: calls,
        cost: {
          knownUsd: known.length === 0 ? null : known.reduce((sum, { cost }) => sum + cost.usd!, 0), calls: calls.length,
          callsWithoutKnownCost: calls.filter(({ cost }) => cost.provenance === 'unknown' || cost.provenance === 'unavailable').length,
        },
        ...(row.answered ? { draft: row.draft, solverInput: row.solver_input, solverFeedback: row.solver_feedback, finalItem: row.final_item } : {}),
      };
    });
    return { preparations };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}

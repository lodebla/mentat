import type { Pool, PoolClient } from 'pg';
import { artifactCheckOf, operationalCode, summariseLatency } from '@mentat/engine';
import type { OperationsAdministration, OperationsInvocation, OperationsJob, OperationsLatency, OperationsTechnicalProblem, OperationsTurn, TesterOperationsView } from '@mentat/contract';
import { inTesterSnapshot } from './tester-elo';

export type TesterOperationsOutcome = { kind: 'ok'; view: TesterOperationsView } | { kind: 'forbidden' } | { kind: 'not_found' };

/** The public name of each kind of worker job; a Tutor turn runs in the web process and is the job `tutor_turn`. */
const JOB_TYPES: Readonly<Record<string, string>> = {
  create_project: 'project_creation',
  import_repository: 'repository_import',
  evaluate_exercise: 'exercise_evaluation',
  propose_performances: 'performance_proposal',
  generate_roadmap: 'roadmap_generation',
  prepare_exercise: 'exercise_preparation',
  generate_artifact: 'artifact_generation',
  refresh_artifact_data: 'artifact_data_refresh',
};

/** How a model stop for silence is written on an invocation (`PiAiInvocationError` of the silence ceiling); the Tutor writes the same text since I12. */
const SILENCE_MESSAGE = '%silence limit%';
/**
 * An invocation `a` stopped by the silence ceiling, with `$2` = SILENCE_MESSAGE. Before I12 a Tutor stop carried no text: a stop of a turn the learner did not
 * stop is the silence ceiling there.
 */
const SILENCE_STOP = `a.cause = 'stopped' AND (a.error_message ILIKE $2 OR (a.tutor_turn_id IS NOT NULL AND a.error_message IS NULL
  AND NOT EXISTS (SELECT 1 FROM tutor_turns stopped WHERE stopped.id = a.tutor_turn_id AND stopped.stopped_by_learner)))`;
const IMPORT_LIMIT_CODES = ['repository_content_limit', 'repository_transfer_limit'];
const millisecondsBetween = (to: string, from: string) => `(EXTRACT(EPOCH FROM (${to} - ${from})) * 1000)::float8`;

const iso = (value: Date | null): string | null => value === null ? null : value.toISOString();

interface ExecutionRow {
  work_id: string; work_type: string; priority: number; slot: number | null; queued_at: Date | null; claimed_at: Date; completed_at: Date | null; started_at: Date | null;
  outcome: string | null; work_reason: string | null; run_status: string | null; run_failure: string | null; invocations: number;
}
interface TurnRow { id: string; session_id: string; status: string; started_at: Date; completed_at: Date | null; failure_unavailability: string | null; stopped_by_learner: boolean; invocations: number; last_refusal: string | null; last_fault: string | null }
interface AttemptRow { id: string; owner: string; model_config_id: string; role: string; status: OperationsInvocation['status']; attempt_class: string | null; cause: string | null; validation: string | null; unavailability: string | null; rejection_reason: string | null; started_at: Date; duration_ms: number | null }

async function readJobs(client: PoolClient, projectId: string): Promise<OperationsJob[]> {
  const executions = await client.query<ExecutionRow>(
    `SELECT e.work_id, e.work_type, e.priority, e.slot, e.queued_at, e.claimed_at, e.started_at, e.completed_at, e.outcome,
            w.outcome->>'reason' AS work_reason, r.status AS run_status, r.failure_reason AS run_failure,
            (SELECT count(*) FROM provider_attempts a WHERE a.work_id = e.work_id AND a.tutor_turn_id IS NULL AND a.started_at >= e.claimed_at
               AND (e.completed_at IS NULL OR a.started_at <= e.completed_at))::int AS invocations
     FROM worker_executions e LEFT JOIN work_items w ON w.id = e.work_id LEFT JOIN exercise_evaluation_runs r ON r.id = e.cycle_id AND r.work_id = e.work_id
     WHERE e.project_id = $1 AND e.work_id IS NOT NULL ORDER BY e.claimed_at, e.id`, [projectId]);
  const jobs = executions.rows.map((row): OperationsJob => {
    const interruptionReason = row.outcome === 'interrupted' ? 'worker_restarted'
      : row.run_status === 'error' ? operationalCode(row.run_failure) ?? 'technical_error'
        : row.outcome === 'failed' ? operationalCode(row.work_reason) ?? 'technical_error' : null;
    return {
      workId: row.work_id, type: JOB_TYPES[row.work_type] ?? operationalCode(row.work_type) ?? 'technical_error', priority: row.priority, slot: row.priority > 0 ? 'interactive' : 'background',
      slotNumber: row.slot, attempt: Math.max(1, row.invocations), queuedAt: iso(row.queued_at), startedAt: row.claimed_at.toISOString(), finishedAt: iso(row.completed_at),
      outcome: operationalCode(row.outcome === 'accepted' ? 'requeued' : row.outcome) ?? (row.started_at ? 'running' : 'waiting'), interruptionReason,
    };
  });
  // The Tutor turns: interactive, in the web process. A silence, a refused turn or a provider fault is the reason it was interrupted.
  const turns = await client.query<TurnRow>(
    `SELECT t.id, t.session_id, t.status, t.started_at, t.completed_at, t.failure_unavailability, t.stopped_by_learner,
            (SELECT count(*) FROM provider_attempts a WHERE a.tutor_turn_id = t.id)::int AS invocations,
            (SELECT a.rejection_reason FROM provider_attempts a WHERE a.tutor_turn_id = t.id AND a.validation = 'refused' ORDER BY a.attempt_number DESC LIMIT 1) AS last_refusal,
            (SELECT CASE WHEN ${SILENCE_STOP} THEN 'silence' ELSE COALESCE(a.unavailability, a.cause, a.attempt_class) END
               FROM provider_attempts a WHERE a.tutor_turn_id = t.id ORDER BY a.attempt_number DESC LIMIT 1) AS last_fault
     FROM tutor_turns t WHERE t.project_id = $1 ORDER BY t.ordinal`, [projectId, SILENCE_MESSAGE]);
  for (const turn of turns.rows) {
    jobs.push({
      workId: turn.id, type: 'tutor_turn', priority: 1, slot: 'interactive', slotNumber: null, attempt: Math.max(1, turn.invocations), queuedAt: null,
      startedAt: turn.started_at.toISOString(), finishedAt: iso(turn.completed_at), outcome: operationalCode(turn.status) ?? 'technical_error',
      interruptionReason: turn.status !== 'failed' ? null
        : turn.stopped_by_learner ? 'stopped_by_learner' : operationalCode(turn.failure_unavailability ?? turn.last_fault ?? turn.last_refusal) ?? 'technical_error',
    });
  }
  return jobs.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
}

const invocationOf = (row: AttemptRow): OperationsInvocation => ({
  providerAttemptId: row.id, role: row.role, status: row.status, unavailability: operationalCode(row.unavailability), cause: operationalCode(row.cause),
  startedAt: row.started_at.toISOString(), durationMs: row.duration_ms,
});

async function readAdministrations(client: PoolClient, projectId: string): Promise<OperationsAdministration[]> {
  const runs = await client.query<{ id: string; exercise_id: string; status: 'active' | 'evaluated' | 'error'; failure_reason: string | null; created_at: Date; closed_at: Date | null }>(
    `SELECT r.id, r.exercise_id, r.status, r.failure_reason, r.created_at, r.closed_at FROM exercise_evaluation_runs r JOIN exercise_administrations x ON x.id = r.exercise_id
     WHERE x.project_id = $1 ORDER BY r.created_at, r.cycle_number, r.id`, [projectId]);
  const attempts = await client.query<AttemptRow>(
    `SELECT a.id, a.evaluation_run_id AS owner, a.model_config_id, a.role, COALESCE(a.attempt_class, a.status) AS status, a.attempt_class, a.cause, a.validation, a.unavailability,
            a.rejection_reason, a.started_at, a.duration_ms
     FROM provider_attempts a JOIN exercise_evaluation_runs r ON r.id = a.evaluation_run_id JOIN exercise_administrations x ON x.id = r.exercise_id
     WHERE x.project_id = $1 ORDER BY a.attempt_number, a.started_at`, [projectId]);
  const administrations = new Map<string, OperationsAdministration['cycles']>();
  for (const run of runs.rows) {
    const cycles = administrations.get(run.exercise_id) ?? [];
    cycles.push({
      cycleId: run.id, status: run.status, failureReason: operationalCode(run.failure_reason), startedAt: run.created_at.toISOString(), closedAt: iso(run.closed_at),
      invocations: attempts.rows.filter((attempt) => attempt.owner === run.id).map(invocationOf),
    });
    administrations.set(run.exercise_id, cycles);
  }
  return [...administrations].map(([exerciseId, cycles]) => ({ exerciseId, cycles }));
}

async function readTurns(client: PoolClient, projectId: string): Promise<OperationsTurn[]> {
  const turns = await client.query<{ id: string; session_id: string; status: string; started_at: Date; completed_at: Date | null; last_of_session: boolean }>(
    `SELECT t.id, t.session_id, t.status, t.started_at, t.completed_at,
            t.ordinal = max(t.ordinal) OVER (PARTITION BY t.session_id) AS last_of_session
     FROM tutor_turns t WHERE t.project_id = $1 ORDER BY t.ordinal`, [projectId]);
  const corrections = await client.query<AttemptRow>(
    `SELECT a.id, a.tutor_turn_id AS owner, a.model_config_id, a.role, a.attempt_class AS status, a.attempt_class, a.cause, a.validation, a.unavailability, a.rejection_reason, a.started_at, a.duration_ms
     FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id
     WHERE t.project_id = $1 AND ((a.attempt_class = 'received' AND a.validation = 'refused') OR (a.attempt_class = 'failed' AND a.cause = 'invalid_output'))
     ORDER BY a.attempt_number`, [projectId]);
  // A session left for another node whose continuity summary was attempted and not written afterwards (T12, FIXT14): the change completed without it.
  const missing = await client.query<{ session_id: string }>(
    `SELECT c.session_id FROM context_summary_attempts c WHERE c.project_id = $1 AND c.kind = 'continuity' AND c.session_id IS NOT NULL AND c.outcome IN ('failed', 'unavailable')
     GROUP BY c.session_id
     HAVING NOT EXISTS (SELECT 1 FROM context_summaries s WHERE s.session_id = c.session_id AND s.kind = 'continuity' AND s.created_at >= max(c.started_at))`, [projectId]);
  const missingSessions = new Set(missing.rows.map((row) => row.session_id));
  return turns.rows.map((turn) => ({
    turnId: turn.id, sessionId: turn.session_id, status: operationalCode(turn.status) ?? 'technical_error', startedAt: turn.started_at.toISOString(), completedAt: iso(turn.completed_at),
    corrections: corrections.rows.filter((attempt) => attempt.owner === turn.id)
      .map((attempt) => ({ providerAttemptId: attempt.id, reason: operationalCode(attempt.rejection_reason ?? attempt.cause) ?? 'refused', modelConfigId: attempt.model_config_id })),
    continuitySummaryMissing: turn.last_of_session && missingSessions.has(turn.session_id),
  }));
}

async function readLatencies(client: PoolClient, projectId: string): Promise<OperationsLatency[]> {
  const samples = await client.query<{ phase: OperationsLatency['phase']; ms: number }>(
    `SELECT 'tutor_first_token' AS phase, ${millisecondsBetween('first.started_at', 't.started_at')} + first.first_token_ms AS ms
       FROM tutor_turns t JOIN LATERAL (SELECT a.started_at, a.first_token_ms FROM provider_attempts a WHERE a.tutor_turn_id = t.id AND a.first_token_ms IS NOT NULL
         ORDER BY a.attempt_number LIMIT 1) first ON true WHERE t.project_id = $1
     UNION ALL SELECT 'tutor_turn_end', ${millisecondsBetween('t.completed_at', 't.started_at')} FROM tutor_turns t
       WHERE t.project_id = $1 AND t.status IN ('completed', 'failed') AND t.completed_at IS NOT NULL
     UNION ALL SELECT 'evaluation_wait', ${millisecondsBetween('r.closed_at', 'r.created_at')} FROM exercise_evaluation_runs r JOIN exercise_administrations x ON x.id = r.exercise_id
       WHERE x.project_id = $1 AND r.closed_at IS NOT NULL AND EXISTS (SELECT 1 FROM provider_attempts a WHERE a.evaluation_run_id = r.id)
     UNION ALL SELECT CASE w.work_type WHEN 'generate_roadmap' THEN 'roadmap_generation' ELSE 'pool_generation' END, ${millisecondsBetween('w.completed_at', 'w.accepted_at')}
       FROM work_items w WHERE w.project_id = $1 AND w.work_type IN ('generate_roadmap', 'prepare_exercise') AND w.status IN ('completed', 'failed') AND w.completed_at IS NOT NULL
     UNION ALL SELECT 'queue_wait', ${millisecondsBetween('e.started_at', 'COALESCE(e.queued_at, e.claimed_at)')} FROM worker_executions e
       WHERE e.project_id = $1 AND e.priority > 0 AND e.started_at IS NOT NULL`, [projectId]);
  const phases: OperationsLatency['phase'][] = ['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait'];
  return phases.map((phase) => ({ phase, ...summariseLatency(samples.rows.filter((row) => row.phase === phase).map((row) => Math.round(row.ms))) }));
}

/** Every provider invocation of the project: the Tutor's through its turns, the others through their work item. */
const PROJECT_ATTEMPTS = `(SELECT a.* FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id WHERE t.project_id = $1
  UNION ALL SELECT a.* FROM provider_attempts a JOIN work_items w ON w.id = a.work_id WHERE w.project_id = $1 AND a.tutor_turn_id IS NULL)`;

async function readTechnicalProblems(client: PoolClient, projectId: string): Promise<OperationsTechnicalProblem[]> {
  const problems = await client.query<{ kind: OperationsTechnicalProblem['kind']; occurred_at: Date; work_id: string; reason: string | null }>(
    `SELECT 'silence_cap' AS kind, COALESCE(a.completed_at, a.started_at) AS occurred_at, COALESCE(a.tutor_turn_id, a.work_id) AS work_id, a.role AS reason
       FROM ${PROJECT_ATTEMPTS} a
       WHERE ${SILENCE_STOP}
     UNION ALL SELECT 'silence_cap', COALESCE(i.completed_at, i.updated_at), i.work_id, i.error_code FROM repository_imports i WHERE i.project_id = $1 AND i.error_code = 'repository_silence'
     UNION ALL SELECT 'roadmap_restart', min(a.started_at), a.roadmap_generation_work_id, NULL FROM provider_attempts a JOIN roadmap_generation_runs g ON g.work_id = a.roadmap_generation_work_id
       WHERE g.project_id = $1 GROUP BY a.roadmap_generation_work_id, a.cycle_id
       HAVING min(a.attempt_number) > (SELECT min(first.attempt_number) FROM provider_attempts first WHERE first.roadmap_generation_work_id = a.roadmap_generation_work_id)
     UNION ALL SELECT 'roadmap_error', w.completed_at, w.id, w.outcome->>'reason' FROM work_items w
       WHERE w.project_id = $1 AND w.work_type = 'generate_roadmap' AND w.status = 'failed' AND w.completed_at IS NOT NULL AND COALESCE(w.outcome->>'status', 'failed') = 'failed'
     UNION ALL SELECT 'import_over_limit', COALESCE(i.completed_at, i.updated_at), i.work_id, i.error_code FROM repository_imports i
       WHERE i.project_id = $1 AND i.error_code = ANY($3::text[])
     ORDER BY occurred_at, kind`, [projectId, SILENCE_MESSAGE, IMPORT_LIMIT_CODES]);
  return problems.rows.map((row) => ({ kind: row.kind, occurredAt: row.occurred_at.toISOString(), workId: row.work_id, reason: operationalCode(row.reason) }));
}

async function readArtifacts(client: PoolClient, projectId: string): Promise<Pick<TesterOperationsView, 'artifactChecks' | 'artifactGenerations'>> {
  const artifacts = await client.query<{ id: string; type: string; status: string; attempts: number; measurements: unknown }>(
    `SELECT s.id, s.type, s.status, s.attempts, s.measurements FROM static_artifacts s JOIN work_items w ON w.id = s.work_id
     WHERE s.project_id = $1 ORDER BY w.accepted_seq, s.id`, [projectId]);
  const artifactChecks: TesterOperationsView['artifactChecks'] = [];
  const artifactGenerations: TesterOperationsView['artifactGenerations'] = [];
  for (const artifact of artifacts.rows) {
    const measurements = Array.isArray(artifact.measurements) ? artifact.measurements as unknown[] : [];
    let tokens = 0;
    let generatorMs = 0;
    for (const measurement of measurements) {
      const check = artifactCheckOf(measurement, artifact.type);
      if (check) artifactChecks.push({ artifactId: artifact.id, ...check, type: operationalCode(check.type) ?? artifact.type });
      const entry = measurement !== null && typeof measurement === 'object' ? measurement as { tokens?: Record<string, unknown> | null; generationMs?: unknown } : {};
      for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        const value = entry.tokens?.[key];
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) tokens += value;
      }
      if (typeof entry.generationMs === 'number' && Number.isFinite(entry.generationMs) && entry.generationMs > 0) generatorMs += entry.generationMs;
    }
    if (artifact.status !== 'pending') {
      artifactGenerations.push({ artifactId: artifact.id, type: artifact.type, attempts: artifact.attempts, tokens: Math.round(tokens), generatorMs: Math.round(generatorMs), fallback: artifact.status === 'fallback' });
    }
  }
  return { artifactChecks, artifactGenerations };
}

/**
 * The operations of one project (I12), for its owner with the tester view enabled and on, in one snapshot: waits with median, p95 and sample size; provider
 * refusals for frequency and quota; worker jobs and Tutor turns; evaluation cycles and invocations per administration; Tutor corrections and missing
 * continuity summaries; artifact checks and generations; technical problems. Only metadata already recorded by the jobs: never an answer, a message, a
 * provider text or repository code, and no threshold, alarm or penalty. Reading it starts and changes nothing.
 */
export async function readTesterOperations(pool: Pool, accountId: string, projectId: string): Promise<TesterOperationsOutcome> {
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterOperationsView> => {
    const rejections = await client.query<{ rate_limited: number; quota: number }>(
      `SELECT count(*) FILTER (WHERE a.unavailability = 'provider_busy' AND a.provider_status IN (429, 529))::int AS rate_limited,
              count(*) FILTER (WHERE a.unavailability = 'quota_exhausted')::int AS quota
       FROM ${PROJECT_ATTEMPTS} a WHERE a.attempt_class = 'rejected'`, [projectId]);
    return {
      latencies: await readLatencies(client, projectId),
      providerRejections: { rateLimited: rejections.rows[0]?.rate_limited ?? 0, quota: rejections.rows[0]?.quota ?? 0 },
      jobs: await readJobs(client, projectId),
      administrations: await readAdministrations(client, projectId),
      turns: await readTurns(client, projectId),
      ...await readArtifacts(client, projectId),
      technicalProblems: await readTechnicalProblems(client, projectId),
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}

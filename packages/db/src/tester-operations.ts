import type { Pool, PoolClient } from 'pg';
import { TECHNICAL_RETENTION_MS, artifactCheckOf, operationalCode, summariseLatency } from '@mentat/engine';
import type {
  OperationsAdministration, OperationsInvocation, OperationsJob, OperationsLatency, OperationsTechnicalProblem, OperationsTurn, TechnicalDetails, TesterOperationsView,
} from '@mentat/contract';
import { inTesterSnapshot } from './tester-elo';
import { technicalContentExpired } from './technical-retention';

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

/** Every list of the view holds the most recent entries only, most recent first; the latencies summarise the whole history. */
export const OPERATIONS_LIST_LIMIT = 100;
const IMPORT_LIMIT_CODES = ['repository_content_limit', 'repository_transfer_limit'];
const millisecondsBetween = (to: string, from: string) => `(EXTRACT(EPOCH FROM (${to} - ${from})) * 1000)::float8`;
const iso = (value: Date | null): string | null => value === null ? null : value.toISOString();
const newestFirst = <T extends { startedAt: string }>(entries: T[]): T[] => entries.sort((left, right) => right.startedAt.localeCompare(left.startedAt)).slice(0, OPERATIONS_LIST_LIMIT);

interface AttemptRow {
  id: string; tutor_turn_id: string | null; work_id: string | null; evaluation_run_id: string | null; roadmap_generation_work_id: string | null; cycle_id: string | null;
  model_config_id: string; role: string; attempt_number: number; status: OperationsInvocation['status']; attempt_class: string | null; cause: string | null; validation: string | null;
  unavailability: string | null; rejection_reason: string | null; provider_status: number | null; stop_reason: 'silence' | 'no_content' | 'total_duration' | 'cancelled' | null; started_at: Date; completed_at: Date | null; duration_ms: number | null;
  /** I21: a QA simulation replaced the provider call. */
  simulated: boolean;
  /** Its technical content is expired by the retention's own rule (`technicalContentExpired`). */
  technical_expired: boolean;
}

/** An invocation Mentat sent and the provider executed or may have executed: a rejection and a configuration error were never executed (ticket 20). */
const executed = (attempt: AttemptRow) => attempt.attempt_class !== 'rejected' && attempt.attempt_class !== 'configuration_error';
/** Why the last invocation of a failed Tutor turn ended it, as a code: the silence ceiling or a cancellation, the refusal that used the last correction, or the fault. */
const tutorFault = (attempt: AttemptRow | undefined): string | null => !attempt ? null
  : attempt.stop_reason ?? (attempt.validation === 'refused' ? attempt.rejection_reason ?? 'refused' : attempt.unavailability ?? attempt.cause ?? attempt.attempt_class);

/**
 * I22: the technical content of an entry (raw outputs, the Tutor's trace, provider error texts) expires as the technical retention (F19) clears it: when every
 * invocation of it is expired by the retention's rule, never while the entry is still open. A concluded entry with no invocation never had any: `none`. Its
 * measurements stay.
 */
function technicalDetailsOf(concludedAt: Date | null, attempts: readonly AttemptRow[]): TechnicalDetails {
  if (concludedAt === null || attempts.some((attempt) => attempt.completed_at === null)) return 'available';
  if (attempts.length === 0) return 'none';
  return attempts.every((attempt) => attempt.technical_expired) ? 'expired' : 'available';
}

/**
 * The invocations of the project, read once (indexed by project on the Tutor turns and the work items, then by turn or work on the invocations): the Tutor's
 * through its turns, every other role's through its work item.
 */
async function readAttempts(client: PoolClient, projectId: string, cutoff: Date): Promise<AttemptRow[]> {
  const columns = `a.id, a.tutor_turn_id, a.work_id, a.evaluation_run_id, a.roadmap_generation_work_id, a.cycle_id, a.model_config_id, a.role, a.attempt_number,
    COALESCE(a.attempt_class, a.status) AS status, a.attempt_class, a.cause, a.validation, a.unavailability, a.rejection_reason, a.provider_status, a.stop_reason,
    a.started_at, a.completed_at, a.duration_ms, a.simulation_id IS NOT NULL AS simulated, ${technicalContentExpired('a', '$2::timestamptz')} AS technical_expired`;
  const rows = await client.query<AttemptRow>(
    `SELECT ${columns} FROM tutor_turns t JOIN provider_attempts a ON a.tutor_turn_id = t.id WHERE t.project_id = $1
     UNION ALL SELECT ${columns} FROM work_items w JOIN provider_attempts a ON a.work_id = w.id WHERE w.project_id = $1 AND a.tutor_turn_id IS NULL
     ORDER BY started_at, attempt_number, id`, [projectId, cutoff]);
  return rows.rows;
}

function groupBy<K, T>(entries: readonly T[], key: (entry: T) => K | null): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const entry of entries) {
    const value = key(entry);
    if (value === null) continue;
    const group = groups.get(value);
    if (group) group.push(entry); else groups.set(value, [entry]);
  }
  return groups;
}

interface ExecutionRow {
  work_id: string; work_type: string; priority: number; slot: number | null; queued_at: Date | null; claimed_at: Date; completed_at: Date | null; started_at: Date | null;
  outcome: string | null; work_reason: string | null; run_status: string | null; run_failure: string | null;
  /** When the work the execution served concluded (its evaluation cycle, for an evaluation); null while it is open. */
  work_concluded_at: Date | null;
}
interface TurnRow { id: string; session_id: string; status: string; started_at: Date; completed_at: Date | null; failure_unavailability: string | null; stopped_by_learner: boolean; last_of_session: boolean }
/** A Tutor turn is concluded once completed or failed. */
const turnConcluded = (turn: TurnRow): Date | null => turn.status === 'completed' || turn.status === 'failed' ? turn.completed_at ?? turn.started_at : null;

async function readExecutions(client: PoolClient, projectId: string): Promise<ExecutionRow[]> {
  const executions = await client.query<ExecutionRow>(
    `SELECT e.work_id, e.work_type, e.priority, e.slot, e.queued_at, e.claimed_at, e.started_at, e.completed_at, e.outcome,
            w.outcome->>'reason' AS work_reason, r.status AS run_status, r.failure_reason AS run_failure,
            CASE WHEN e.completed_at IS NULL THEN NULL
              WHEN r.id IS NOT NULL THEN CASE WHEN r.status IN ('evaluated', 'error') THEN COALESCE(r.closed_at, e.completed_at) END
              WHEN w.id IS NULL THEN e.completed_at
              WHEN w.status IN ('completed', 'failed') THEN COALESCE(w.completed_at, e.completed_at) END AS work_concluded_at
     FROM worker_executions e LEFT JOIN work_items w ON w.id = e.work_id LEFT JOIN exercise_evaluation_runs r ON r.id = e.cycle_id AND r.work_id = e.work_id
     WHERE e.project_id = $1 AND e.work_id IS NOT NULL ORDER BY e.claimed_at DESC, e.id DESC LIMIT $2`, [projectId, OPERATIONS_LIST_LIMIT]);
  return executions.rows;
}

async function readTurnRows(client: PoolClient, projectId: string): Promise<TurnRow[]> {
  const turns = await client.query<TurnRow>(
    `SELECT id, session_id, status, started_at, completed_at, failure_unavailability, stopped_by_learner, last_of_session FROM (
       SELECT t.*, t.ordinal = max(t.ordinal) OVER (PARTITION BY t.session_id) AS last_of_session FROM tutor_turns t WHERE t.project_id = $1) t
     ORDER BY ordinal DESC LIMIT $2`, [projectId, OPERATIONS_LIST_LIMIT]);
  return turns.rows;
}

function jobsOf(executions: readonly ExecutionRow[], turns: readonly TurnRow[], attempts: readonly AttemptRow[]): OperationsJob[] {
  const byWork = groupBy(attempts.filter((attempt) => attempt.tutor_turn_id === null && executed(attempt)), (attempt) => attempt.work_id);
  // An execution owns the invocations sent from its claim to its end; one left without an end (a worker died) ends where the next execution of its work begins.
  const nextClaim = new Map<ExecutionRow, Date>();
  for (const [, runs] of groupBy(executions, (execution) => execution.work_id)) {
    runs.sort((left, right) => left.claimed_at.getTime() - right.claimed_at.getTime());
    runs.forEach((run, index) => { const next = runs[index + 1]; if (next) nextClaim.set(run, next.claimed_at); });
  }
  const jobs = executions.map((row): OperationsJob => {
    const end = row.completed_at ?? nextClaim.get(row) ?? null;
    const sent = (byWork.get(row.work_id) ?? []).filter((attempt) => attempt.started_at >= row.claimed_at
      && (end === null || (row.completed_at ? attempt.started_at <= end : attempt.started_at < end)));
    const interruptionReason = row.outcome === 'interrupted' ? 'worker_restarted'
      : row.run_status === 'error' ? operationalCode(row.run_failure) ?? 'technical_error'
        : row.outcome === 'failed' ? operationalCode(row.work_reason) ?? 'technical_error' : null;
    return {
      workId: row.work_id, type: JOB_TYPES[row.work_type] ?? operationalCode(row.work_type) ?? 'technical_error', priority: row.priority, slot: row.priority > 0 ? 'interactive' : 'background',
      slotNumber: row.slot, attempt: Math.max(1, sent.length), queuedAt: iso(row.queued_at), startedAt: row.claimed_at.toISOString(), finishedAt: iso(row.completed_at),
      outcome: operationalCode(row.outcome === 'accepted' ? 'requeued' : row.outcome) ?? (row.started_at ? 'running' : 'waiting'), interruptionReason,
      ...(sent.some((attempt) => attempt.simulated) ? { simulated: true as const } : {}),
      // The execution's technical content stays while its work is open (F19), as the retention keeps it.
      technicalDetails: technicalDetailsOf(row.work_concluded_at, sent),
    };
  });
  // The Tutor turns: interactive, in the web process.
  const byTurn = groupBy(attempts, (attempt) => attempt.tutor_turn_id);
  for (const turn of turns) {
    const own = byTurn.get(turn.id) ?? [];
    jobs.push({
      workId: turn.id, type: 'tutor_turn', priority: 1, slot: 'interactive', slotNumber: null, attempt: Math.max(1, own.filter(executed).length), queuedAt: null,
      startedAt: turn.started_at.toISOString(), finishedAt: iso(turn.completed_at), outcome: operationalCode(turn.status) ?? 'technical_error',
      interruptionReason: turn.status !== 'failed' ? null
        : turn.stopped_by_learner ? 'stopped_by_learner' : operationalCode(turn.failure_unavailability ?? tutorFault(own.at(-1))) ?? 'technical_error',
      ...(own.some((attempt) => attempt.simulated) ? { simulated: true as const } : {}),
      technicalDetails: technicalDetailsOf(turnConcluded(turn), own),
    });
  }
  return newestFirst(jobs);
}

const invocationOf = (row: AttemptRow): OperationsInvocation => ({
  providerAttemptId: row.id, role: row.role, status: row.status, unavailability: operationalCode(row.unavailability), cause: operationalCode(row.cause),
  startedAt: row.started_at.toISOString(), durationMs: row.duration_ms, ...(row.simulated ? { simulated: true as const } : {}),
});

async function readAdministrations(client: PoolClient, projectId: string, attempts: readonly AttemptRow[]): Promise<OperationsAdministration[]> {
  const runs = await client.query<{ id: string; exercise_id: string; status: 'active' | 'evaluated' | 'error'; failure_reason: string | null; created_at: Date; closed_at: Date | null }>(
    `SELECT r.id, r.exercise_id, r.status, r.failure_reason, r.created_at, r.closed_at
     FROM (SELECT x.id, x.shown_at FROM exercise_administrations x WHERE x.project_id = $1 ORDER BY x.shown_at DESC, x.id DESC LIMIT $2) x
     JOIN exercise_evaluation_runs r ON r.exercise_id = x.id
     ORDER BY x.shown_at DESC, x.id DESC, r.cycle_number, r.created_at, r.id`, [projectId, OPERATIONS_LIST_LIMIT]);
  const byRun = groupBy(attempts, (attempt) => attempt.evaluation_run_id);
  const administrations = new Map<string, OperationsAdministration['cycles']>();
  for (const run of runs.rows) {
    const cycles = administrations.get(run.exercise_id) ?? [];
    cycles.push({
      cycleId: run.id, status: run.status, failureReason: operationalCode(run.failure_reason), startedAt: run.created_at.toISOString(), closedAt: iso(run.closed_at),
      invocations: (byRun.get(run.id) ?? []).map(invocationOf),
      technicalDetails: technicalDetailsOf(run.status === 'active' ? null : run.closed_at ?? run.created_at, byRun.get(run.id) ?? []),
    });
    administrations.set(run.exercise_id, cycles);
  }
  return [...administrations].map(([exerciseId, cycles]) => ({ exerciseId, cycles }));
}

async function readTurns(client: PoolClient, projectId: string, turns: readonly TurnRow[], attempts: readonly AttemptRow[]): Promise<OperationsTurn[]> {
  const corrections = groupBy(attempts.filter((attempt) => attempt.tutor_turn_id !== null
    && ((attempt.attempt_class === 'received' && attempt.validation === 'refused') || (attempt.attempt_class === 'failed' && attempt.cause === 'invalid_output'))), (attempt) => attempt.tutor_turn_id);
  // A session left for another node whose continuity summary was attempted and not written afterwards (T12, FIXT14): the change completed without it.
  const missing = await client.query<{ session_id: string }>(
    `SELECT c.session_id FROM context_summary_attempts c WHERE c.project_id = $1 AND c.kind = 'continuity' AND c.session_id IS NOT NULL AND c.outcome IN ('failed', 'unavailable')
     GROUP BY c.session_id
     HAVING NOT EXISTS (SELECT 1 FROM context_summaries s WHERE s.session_id = c.session_id AND s.kind = 'continuity' AND s.created_at >= max(c.started_at))`, [projectId]);
  const missingSessions = new Set(missing.rows.map((row) => row.session_id));
  return turns.map((turn) => ({
    turnId: turn.id, sessionId: turn.session_id, status: operationalCode(turn.status) ?? 'technical_error', startedAt: turn.started_at.toISOString(), completedAt: iso(turn.completed_at),
    corrections: (corrections.get(turn.id) ?? [])
      .map((attempt) => ({ providerAttemptId: attempt.id, reason: operationalCode(attempt.rejection_reason ?? attempt.cause) ?? 'refused', modelConfigId: attempt.model_config_id })),
    continuitySummaryMissing: turn.last_of_session && missingSessions.has(turn.session_id),
    ...(attempts.some((attempt) => attempt.tutor_turn_id === turn.id && attempt.simulated) ? { simulated: true as const } : {}),
    technicalDetails: technicalDetailsOf(turnConcluded(turn), attempts.filter((attempt) => attempt.tutor_turn_id === turn.id)),
  }));
}

/**
 * The waits of the given projects by phase (I12), with median, p95 and sample size; the tester diagnostics read one project, the personal dashboard (I11)
 * all of the owner's. The evaluation wait starts when the cycle can run: the answer is not evaluated while the self-assessment is open (the lease waits for
 * it), so the time the learner spends on it, voluntary, is never part of the wait. With `perPhaseLimit`, only the most recent samples of each phase (the id
 * breaks ties between equal instants), and `reached` says per phase whether older ones were left out.
 */
export async function readLatencies(client: PoolClient, projectIds: readonly string[], perPhaseLimit: number | null = null): Promise<{
  latencies: OperationsLatency[]; reached: Record<OperationsLatency['phase'], boolean>;
}> {
  // One sample more than the cap says the cap was reached.
  const samples = await client.query<{ phase: OperationsLatency['phase']; ms: number; recency: string }>(
    `SELECT phase, ms, recency FROM (SELECT phase, ms, row_number() OVER (PARTITION BY phase ORDER BY at DESC, id DESC) AS recency FROM (
     SELECT 'tutor_first_token' AS phase, ${millisecondsBetween('first.started_at', 't.started_at')} + first.first_token_ms AS ms, t.started_at AS at, t.id::text AS id
       FROM tutor_turns t JOIN LATERAL (SELECT a.started_at, a.first_token_ms FROM provider_attempts a WHERE a.tutor_turn_id = t.id AND a.first_token_ms IS NOT NULL
         ORDER BY a.attempt_number LIMIT 1) first ON true WHERE t.project_id = ANY($1::uuid[])
     UNION ALL SELECT 'tutor_turn_end', ${millisecondsBetween('t.completed_at', 't.started_at')}, t.completed_at, t.id::text FROM tutor_turns t
       WHERE t.project_id = ANY($1::uuid[]) AND t.status IN ('completed', 'failed') AND t.completed_at IS NOT NULL
     UNION ALL SELECT 'evaluation_wait', ${millisecondsBetween('r.closed_at', 'GREATEST(r.created_at, x.difficulty_reported_at)')}, r.closed_at, r.id::text
       FROM exercise_evaluation_runs r JOIN exercise_administrations x ON x.id = r.exercise_id
       WHERE x.project_id = ANY($1::uuid[]) AND r.closed_at IS NOT NULL AND EXISTS (SELECT 1 FROM provider_attempts a WHERE a.evaluation_run_id = r.id)
     UNION ALL SELECT CASE w.work_type WHEN 'generate_roadmap' THEN 'roadmap_generation' ELSE 'pool_generation' END, ${millisecondsBetween('w.completed_at', 'w.accepted_at')}, w.completed_at, w.id::text
       FROM work_items w WHERE w.project_id = ANY($1::uuid[]) AND w.work_type IN ('generate_roadmap', 'prepare_exercise') AND w.status IN ('completed', 'failed') AND w.completed_at IS NOT NULL
     UNION ALL SELECT 'queue_wait', ${millisecondsBetween('e.started_at', 'COALESCE(e.queued_at, e.claimed_at)')}, e.started_at, e.id::text FROM worker_executions e
       WHERE e.project_id = ANY($1::uuid[]) AND e.priority > 0 AND e.started_at IS NOT NULL) samples) ranked
     WHERE $2::int IS NULL OR recency <= $2::int + 1`, [projectIds, perPhaseLimit]);
  const phases: OperationsLatency['phase'][] = ['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait'];
  const kept = perPhaseLimit === null ? samples.rows : samples.rows.filter((row) => Number(row.recency) <= perPhaseLimit);
  const byPhase = groupBy(kept, (row) => row.phase);
  const reached = new Set(samples.rows.filter((row) => perPhaseLimit !== null && Number(row.recency) > perPhaseLimit).map((row) => row.phase));
  return {
    latencies: phases.map((phase) => ({ phase, ...summariseLatency((byPhase.get(phase) ?? []).map((row) => Math.round(row.ms))) })),
    reached: Object.fromEntries(phases.map((phase) => [phase, reached.has(phase)])) as Record<OperationsLatency['phase'], boolean>,
  };
}

async function readTechnicalProblems(client: PoolClient, projectId: string, attempts: readonly AttemptRow[]): Promise<OperationsTechnicalProblem[]> {
  const problems: OperationsTechnicalProblem[] = [];
  for (const attempt of attempts) {
    const stop = attempt.stop_reason;
    if (!stop || stop === 'cancelled') continue;
    problems.push({
      kind: stop === 'silence' ? 'silence_cap' : stop, occurredAt: (attempt.completed_at ?? attempt.started_at).toISOString(),
      workId: attempt.tutor_turn_id ?? attempt.work_id!, reason: operationalCode(attempt.role),
      ...(attempt.simulated ? { simulated: true as const } : {}),
    });
  }
  // A cycle of a roadmap generation after its first one is a restart.
  for (const [workId, own] of groupBy(attempts, (attempt) => attempt.roadmap_generation_work_id)) {
    const firstCycle = own.reduce((first, attempt) => attempt.attempt_number < first.attempt_number ? attempt : first).cycle_id;
    for (const [cycleId, cycle] of groupBy(own, (attempt) => attempt.cycle_id)) {
      if (cycleId !== firstCycle) problems.push({ kind: 'roadmap_restart', occurredAt: cycle[0]!.started_at.toISOString(), workId, reason: null });
    }
  }
  const rows = await client.query<{ kind: OperationsTechnicalProblem['kind']; occurred_at: Date; work_id: string; reason: string | null }>(
    `SELECT 'silence_cap' AS kind, COALESCE(i.completed_at, i.updated_at) AS occurred_at, i.work_id, i.error_code AS reason FROM repository_imports i
       WHERE i.project_id = $1 AND i.error_code = 'repository_silence'
     UNION ALL SELECT 'roadmap_error', w.completed_at, w.id, w.outcome->>'reason' FROM work_items w
       WHERE w.project_id = $1 AND w.work_type = 'generate_roadmap' AND w.status = 'failed' AND w.completed_at IS NOT NULL AND COALESCE(w.outcome->>'status', 'failed') = 'failed'
     UNION ALL SELECT 'import_over_limit', COALESCE(i.completed_at, i.updated_at), i.work_id, i.error_code FROM repository_imports i
       WHERE i.project_id = $1 AND i.error_code = ANY($2::text[])`, [projectId, IMPORT_LIMIT_CODES]);
  for (const row of rows.rows) problems.push({ kind: row.kind, occurredAt: row.occurred_at.toISOString(), workId: row.work_id, reason: operationalCode(row.reason) });
  return problems.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt) || left.kind.localeCompare(right.kind)).slice(0, OPERATIONS_LIST_LIMIT);
}

async function readArtifacts(client: PoolClient, projectId: string): Promise<Pick<TesterOperationsView, 'artifactChecks' | 'artifactGenerations'>> {
  const artifacts = await client.query<{ id: string; type: string; status: string; attempts: number; measurements: unknown }>(
    `SELECT s.id, s.type, s.status, s.attempts, s.measurements FROM static_artifacts s JOIN work_items w ON w.id = s.work_id
     WHERE s.project_id = $1 ORDER BY w.accepted_seq DESC, s.id DESC LIMIT $2`, [projectId, OPERATIONS_LIST_LIMIT]);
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
  // The checks of one artifact stay in the order they ran; the artifacts come most recent first.
  return { artifactChecks: artifactChecks.slice(0, OPERATIONS_LIST_LIMIT), artifactGenerations };
}

/**
 * The operations of one project (I12), for its owner with the tester view enabled and on, in one snapshot: waits with median, p95 and sample size; provider
 * refusals for frequency and quota; worker jobs and Tutor turns; evaluation cycles and invocations per administration; Tutor corrections and missing
 * continuity summaries; artifact checks and generations; technical problems. Lists hold the `OPERATIONS_LIST_LIMIT` most recent entries. Only metadata already
 * recorded by the jobs: never an answer, a message, a provider text or repository code, and no threshold, alarm or penalty. Reading it starts and changes nothing.
 * I22: each job, turn and cycle says whether its technical details are still kept or expired with the technical logs (`now` places the 90 days).
 */
export async function readTesterOperations(pool: Pool, input: { accountId: string; projectId: string; now: Date }): Promise<TesterOperationsOutcome> {
  const { accountId, projectId } = input;
  const cutoff = new Date(input.now.getTime() - TECHNICAL_RETENTION_MS);
  const outcome = await inTesterSnapshot(pool, accountId, projectId, async (client): Promise<TesterOperationsView> => {
    const attempts = await readAttempts(client, projectId, cutoff);
    const turns = await readTurnRows(client, projectId);
    const rejected = attempts.filter((attempt) => attempt.attempt_class === 'rejected');
    const rhythm = await client.query<{ longest: number | null }>(
      `WITH steps AS (
         SELECT session_id, seq, false AS evaluated FROM tutor_entries
         WHERE project_id = $1 AND author = 'tutor' AND delivery_status = 'delivered' AND NOT interrupted
         UNION ALL
         SELECT session_id, seq, true FROM project_events
         WHERE project_id = $1 AND event_type = 'exercise_evaluation_completed'
       ), runs AS (
         SELECT steps.session_id, evaluated, count(*) FILTER (WHERE evaluated) OVER (PARTITION BY steps.session_id ORDER BY steps.seq) AS segment
         FROM steps JOIN learning_sessions s ON s.id = steps.session_id WHERE s.kind = 'study'
       )
       SELECT max(messages)::int AS longest FROM (
         SELECT count(*) AS messages FROM runs WHERE NOT evaluated GROUP BY session_id, segment
       ) lengths`, [projectId]);
    return {
      longestTutorStreak: rhythm.rows[0]!.longest,
      latencies: (await readLatencies(client, [projectId])).latencies,
      providerRejections: {
        rateLimited: rejected.filter((attempt) => attempt.unavailability === 'provider_busy' && (attempt.provider_status === 429 || attempt.provider_status === 529)).length,
        quota: rejected.filter((attempt) => attempt.unavailability === 'quota_exhausted').length,
      },
      jobs: jobsOf(await readExecutions(client, projectId), turns, attempts),
      administrations: await readAdministrations(client, projectId, attempts),
      turns: await readTurns(client, projectId, turns, attempts),
      ...await readArtifacts(client, projectId),
      technicalProblems: await readTechnicalProblems(client, projectId, attempts),
    };
  });
  return outcome.kind === 'ok' ? { kind: 'ok', view: outcome.value } : outcome;
}

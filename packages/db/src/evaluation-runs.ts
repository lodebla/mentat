import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { applyEloUpdate, deriveRecallRating, feedsLearning, type EloPrediction, type ExerciseItem, type MissingPoints } from '@mentat/engine';
import { bindStudyCredits } from './related-criteria';
import { scheduleAnswer } from './study-memory';
import { appendProjectEvent, buildExerciseView, evaluateExerciseWorkType } from './assessment';
import { mapAttempt, type ProviderAttemptRecord, type ProviderAttemptRow } from './provider-verifications';
import { startExerciseReturnTurn } from './tutor-conversation';
import { calculateProjectLearning, orientationMetByCheck, persistProjectLearning, readProjectEvidence, recordOrientationComparison } from './learning-progress';
import { readCurrentEloState } from './elo-state';
import { settleAssessmentRunAfterEvaluation } from './assessment-runs';
import { distributeReentryResiduals, type ReviewPlanSettings } from './review-plan';
import { readProjectMemoryPolicy } from './memory-policies';
import { requestPreparationAfterOutcome } from './exercise-administration';

/**
 * Worker side of the evaluation contract. A lease is the possession token of one acquisition of the
 * work: every acquisition renews it, and the single commit rechecks ownership, writability, version,
 * cycle and token, discarding a superseded result. No function here calls a provider.
 */

export const exerciseEvaluationQueue = 'exercise.evaluate';

export interface EvaluationLease {
  readonly workId: string;
  readonly token: string;
  readonly runId: string;
  readonly exerciseId: string;
  readonly accountId: string;
  readonly projectId: string;
  readonly exerciseVersion: number;
}

export interface EvaluationJob {
  readonly lease: EvaluationLease;
  readonly item: unknown;
  readonly targetStatement: string | null;
  readonly answer: { readonly kind: 'dont_know' } | { readonly kind: 'answer'; readonly response: Record<string, unknown> };
  readonly perceivedDifficulty: 'easy' | 'effortful' | 'very_hard' | null;
  readonly answeredAt: Date;
  /** The answer adds the points an earlier one missed: those already met, and the earlier answers, oldest first. */
  readonly completes: { readonly keptCriterionIds: readonly string[]; readonly earlierAnswers: readonly string[] } | null;
  readonly consecutiveRejections: number;
  readonly waitedMs: number;
}

export interface EvaluationResult {
  readonly outcome: 'pass' | 'partial' | 'fail';
  readonly criteria: readonly { readonly id: string; readonly met: boolean }[];
  readonly detail: Record<string, unknown>;
  readonly reviewerVersion: string | null;
  readonly closedScorerVersion: string | null;
  readonly engineVersion: string;
  readonly policyVersion: string;
}

export type EvaluationFailureReason =
  | 'provider_busy'
  | 'quota_exhausted'
  | 'reconnect_required'
  | 'key_missing'
  | 'key_unreadable'
  | 'key_wrong'
  | 'key_check_missing'
  | 'secret_corrupt'
  | 'misconfigured'
  | 'provider_disclosure_required'
  | 'limit_reached'
  | 'interrupted'
  | 'invalid_item';

export type CommitOutcome =
  | { readonly status: 'committed'; readonly evidenceId: string; readonly seq: number }
  | { readonly status: 'discarded'; readonly reason: 'stale_lease' | 'superseded' | 'account_inactive' };

export type FailureOutcome =
  | { readonly status: 'recorded'; readonly seq: number }
  | { readonly status: 'discarded'; readonly reason: 'stale_lease' | 'superseded' | 'account_inactive' };

/** Atomically claim and enqueue a work, so a crash cannot leave an orphaned claim. */
export async function claimWorkForQueue(
  pool: Pool,
  workId: string,
  now: Date,
  enqueue: (client: PoolClient) => Promise<unknown>,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query(
      `UPDATE work_items SET queued_at = $2 WHERE id = $1 AND status = 'accepted' AND queued_at IS NULL`,
      [workId, now],
    );
    if (result.rowCount === 1) await enqueue(client);
    await client.query('COMMIT');
    return result.rowCount === 1;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** Recover claims left by older versions that could crash before creating a queue message. */
export async function recoverOrphanedEvaluationClaims(pool: Pool): Promise<void> {
  await pool.query(
    `UPDATE work_items w SET queued_at = NULL
     WHERE w.work_type = $1 AND w.status = 'accepted' AND w.queued_at IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pgboss.job j
         WHERE j.name = $2 AND j.data->>'workId' = w.id::text
           AND j.state IN ('created', 'retry', 'active')
       )`,
    [evaluateExerciseWorkType, exerciseEvaluationQueue],
  );
}

/** Pin the reviewer once per cycle, including cycles started before this column existed. */
export async function pinEvaluationReviewer(pool: Pool, runId: string, candidateId: string | null): Promise<string | null> {
  const result = await pool.query<{ reviewer_model_config_id: string | null }>(
    `UPDATE exercise_evaluation_runs r
     SET reviewer_model_config_id = COALESCE(
       r.reviewer_model_config_id,
       (SELECT model_config_id FROM provider_attempts WHERE evaluation_run_id = r.id ORDER BY attempt_number LIMIT 1),
       $2
     )
     WHERE r.id = $1 RETURNING reviewer_model_config_id`,
    [runId, candidateId],
  );
  return result.rows[0]?.reviewer_model_config_id ?? null;
}

/** Evaluation works ready to dispatch: enabled (metadata closed), never queued. */
export async function pendingEvaluationWorks(pool: Pool): Promise<readonly string[]> {
  const result = await pool.query<{ id: string }>(
    `SELECT w.id FROM work_items w JOIN accounts a ON a.id = w.account_id
     WHERE w.work_type = $1 AND w.status = 'accepted' AND w.queued_at IS NULL AND a.deactivated_at IS NULL
     ORDER BY w.accepted_at`,
    [evaluateExerciseWorkType],
  );
  return result.rows.map(({ id }) => id);
}

interface WorkRow {
  id: string;
  account_id: string;
  project_id: string;
  status: string;
  exercise_id: string;
  cycle_id: string;
  lease_token: string | null;
}

/**
 * Acquires the work and renews its possession token. Returns null when there is nothing to do:
 * the work is not enabled (metadata barrier), already committed, or its account is inactive.
 */
export async function acquireEvaluationLease(pool: Pool, workId: string, now: Date): Promise<EvaluationJob | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const found = await client.query<WorkRow>(
      `SELECT id, account_id, project_id, status, exercise_id, cycle_id, lease_token
       FROM work_items WHERE id = $1 AND work_type = $2 FOR UPDATE`,
      [workId, evaluateExerciseWorkType],
    );
    const work = found.rows[0];
    if (!work || (work.status !== 'accepted' && work.status !== 'running')) {
      await client.query('ROLLBACK');
      return null;
    }
    const account = await client.query<{ deactivated_at: Date | null }>(
      'SELECT deactivated_at FROM accounts WHERE id = $1 FOR SHARE',
      [work.account_id],
    );
    if (!account.rows[0] || account.rows[0].deactivated_at) {
      await client.query(`UPDATE work_items SET status = 'accepted', queued_at = NULL, lease_token = NULL WHERE id = $1`, [workId]);
      await client.query('COMMIT');
      return null;
    }
    const exercise = await client.query<{
      item: unknown;
      target_statement: string | null;
      answer: EvaluationJob['answer'] | null;
      answered_at: Date | null;
      version: number;
      evaluation_status: string;
      difficulty_status: string;
      perceived_difficulty: EvaluationJob['perceivedDifficulty'];
      completes: MissingPoints | null;
    }>(
      `SELECT item, target_statement, answer, answered_at, version, evaluation_status, difficulty_status, perceived_difficulty, completes
       FROM exercise_administrations WHERE id = $1`,
      [work.exercise_id],
    );
    const administration = exercise.rows[0];
    const run = await client.query<{ consecutive_rejections: number; waited_ms: number }>(
      `SELECT consecutive_rejections, waited_ms FROM exercise_evaluation_runs WHERE id = $1 AND status = 'active'`,
      [work.cycle_id],
    );
    if (
      !administration || !administration.answer || !administration.answered_at || !run.rows[0]
      || administration.evaluation_status !== 'pending' || administration.difficulty_status === 'pending'
    ) {
      await client.query('ROLLBACK');
      return null;
    }
    // A point may have been completed in more than one step: each step names the one before it. An erased answer ends the chain.
    const earlier = administration.completes ? await client.query<{ text: string | null }>(
      `WITH RECURSIVE chain AS (
         SELECT a.answer, a.completes, 1 AS step FROM exercise_administrations a WHERE a.id = $1 AND a.project_id = $2
         UNION ALL
         SELECT a.answer, a.completes, c.step + 1 FROM exercise_administrations a JOIN chain c ON a.id = (c.completes->>'exerciseId')::uuid WHERE a.project_id = $2
       ) SELECT answer->'response'->>'text' AS text FROM chain ORDER BY step DESC`, [administration.completes.exerciseId, work.project_id]) : null;
    const token = randomUUID();
    await client.query(
      `UPDATE work_items SET status = 'running', lease_token = $2, attempt_count = attempt_count + 1,
         started_at = COALESCE(started_at, $3) WHERE id = $1`,
      [workId, token, now],
    );
    await client.query('COMMIT');
    return {
      lease: {
        workId,
        token,
        runId: work.cycle_id,
        exerciseId: work.exercise_id,
        accountId: work.account_id,
        projectId: work.project_id,
        exerciseVersion: administration.version,
      },
      item: administration.item,
      targetStatement: administration.target_statement,
      answer: administration.answer,
      perceivedDifficulty: administration.perceived_difficulty,
      answeredAt: administration.answered_at,
      completes: administration.completes && { keptCriterionIds: administration.completes.keptCriterionIds, earlierAnswers: earlier!.rows.flatMap(({ text }) => text ? [text] : []) },
      consecutiveRejections: run.rows[0].consecutive_rejections,
      waitedMs: run.rows[0].waited_ms,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

type Discard = { readonly status: 'discarded'; readonly reason: 'stale_lease' | 'superseded' | 'account_inactive' };

/**
 * Locks everything the commit depends on, in the order project → work → exercise → run, and rechecks
 * ownership, writability, version, cycle and token. Returns the discard reason when anything moved.
 */
async function lockForCommit(client: PoolClient, lease: EvaluationLease): Promise<Discard | null> {
  // Two grades can redistribute each other's project. Serialize writers, but let the other grade reference this key.
  const project = await client.query(
    'SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR NO KEY UPDATE',
    [lease.projectId, lease.accountId],
  );
  if (project.rowCount === 0) return { status: 'discarded', reason: 'superseded' };
  const work = await client.query<{ status: string; lease_token: string | null; cycle_id: string }>(
    'SELECT status, lease_token, cycle_id FROM work_items WHERE id = $1 FOR UPDATE',
    [lease.workId],
  );
  const current = work.rows[0];
  if (!current || current.status !== 'running' || current.lease_token !== lease.token || current.cycle_id !== lease.runId) {
    return { status: 'discarded', reason: 'stale_lease' };
  }
  const account = await client.query<{ deactivated_at: Date | null }>(
    'SELECT deactivated_at FROM accounts WHERE id = $1 FOR SHARE',
    [lease.accountId],
  );
  if (!account.rows[0] || account.rows[0].deactivated_at) {
    await client.query(`UPDATE work_items SET status = 'accepted', queued_at = NULL, lease_token = NULL WHERE id = $1`, [lease.workId]);
    return { status: 'discarded', reason: 'account_inactive' };
  }
  const exercise = await client.query<{ version: number; evaluation_status: string }>(
    'SELECT version, evaluation_status FROM exercise_administrations WHERE id = $1 FOR UPDATE',
    [lease.exerciseId],
  );
  const run = await client.query<{ status: string }>(
    'SELECT status FROM exercise_evaluation_runs WHERE id = $1 FOR UPDATE',
    [lease.runId],
  );
  if (
    exercise.rows[0]?.version !== lease.exerciseVersion
    || exercise.rows[0].evaluation_status !== 'pending'
    || run.rows[0]?.status !== 'active'
  ) {
    return { status: 'discarded', reason: 'superseded' };
  }
  return null;
}

async function inTransaction<T>(pool: Pool, body: (client: PoolClient) => Promise<{ readonly result: T; readonly commit: boolean }>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { result, commit } = await body(client);
    await client.query(commit ? 'COMMIT' : 'ROLLBACK');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The single commit of a valid evaluation: evidence, run, work, exercise and fact in one transaction, with the distribution a graded
 * sample of a return makes of its concept's other reviews (V09), so a stop never keeps the one without the other.
 */
export async function commitEvaluation(
  pool: Pool,
  job: Pick<EvaluationJob, 'lease' | 'perceivedDifficulty' | 'answeredAt'>,
  result: EvaluationResult,
  now: Date,
  settings: ReviewPlanSettings,
): Promise<CommitOutcome> {
  const { lease } = job;
  return inTransaction<CommitOutcome>(pool, async (client) => {
    const discarded = await lockForCommit(client, lease);
    if (discarded) return { result: discarded, commit: discarded.reason === 'account_inactive' };
    const administration = await client.query<{
      target_id: string;
      target_revision: string;
      snapshot_id: string | null;
      session_id: string | null;
      item: ExerciseItem;
      answer: { kind: string };
      elo_prediction: EloPrediction | null;
      pretest: boolean;
      completes: MissingPoints | null;
    }>(
      `SELECT target_id, target_revision, snapshot_id, session_id, item, answer, elo_prediction, completes,
         EXISTS (SELECT 1 FROM assessment_runs r WHERE r.id = assessment_run_id AND r.kind = 'pretest') AS pretest
       FROM exercise_administrations WHERE id = $1`,
      [lease.exerciseId],
    );
    const target = administration.rows[0];
    if (!target) throw new Error('The administration disappeared during commit.');
    const evidenceId = randomUUID();
    const flags = Array.isArray(result.detail.flags) ? result.detail.flags : [];
    const verdict = target.answer.kind === 'dont_know' ? 'dont_know' : flags.includes('empty') ? 'empty' : flags.includes('off_topic') ? 'off_topic' : result.outcome;
    // V14: the project's policy in force (under its row lock: a migration commits before or after this commit, never across it).
    const policy = await readProjectMemoryPolicy(client, lease.projectId);
    // A pretest answer is a hint, never a memory observation (`feedsLearning`): it measures no recall, whatever its item measures. Nor does
    // an answer that completes the one before, given with the solution just read.
    const recall = deriveRecallRating({ memoryMeasurement: target.pretest || target.completes ? 'none' : target.item.memoryMeasurement, verdict, ruleVersion: policy.recallRuleVersion });
    // The orientation this check meets is read before the check counts: the pairing compares it with what the learner did now.
    const met = await orientationMetByCheck(client, { projectId: lease.projectId, exerciseId: lease.exerciseId, targetId: target.target_id, targetRevision: target.target_revision, level: target.item.level, now });
    // An answer given after any clarification round is practice, not proof: the flag is fixed at birth.
    await client.query(
      `INSERT INTO exercise_evidences
         (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, snapshot_id, outcome,
          criteria, detail, perceived_difficulty, answered_at, reviewer_version, closed_scorer_version, engine_version,
          policy_version, created_at, recall_outcome, fsrs_rating, recall_rule_version, scheduler_policy_version, after_clarification)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22,
         EXISTS (SELECT 1 FROM exercise_clarifications WHERE exercise_id = $2))`,
      [evidenceId, lease.exerciseId, lease.runId, lease.accountId, lease.projectId, target.target_id, target.target_revision,
        target.snapshot_id, result.outcome, JSON.stringify(result.criteria), JSON.stringify(result.detail),
        job.perceivedDifficulty, job.answeredAt, result.reviewerVersion, result.closedScorerVersion, result.engineVersion,
        result.policyVersion, now, recall.recallOutcome, recall.rating, recall.ruleVersion, policy.schedulerPolicyVersion],
    );
    await bindStudyCredits(client, { projectId: lease.projectId, evidenceId, item: target.item });
    if (met) await recordOrientationComparison(client, { projectId: lease.projectId, evidenceId, targetId: target.target_id, targetRevision: target.target_revision, level: target.item.level, verdict, now }, met);
    await client.query(
      `UPDATE exercise_administrations SET evaluation_status = 'evaluated', failure_reason = NULL, version = version + 1
       WHERE id = $1`,
      [lease.exerciseId],
    );
    await client.query(`UPDATE exercise_evaluation_runs SET status = 'evaluated', closed_at = $2 WHERE id = $1`, [lease.runId, now]);
    const eventId = randomUUID();
    const seq = Number((await client.query<{ seq: number }>('SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1', [lease.projectId])).rows[0]!.seq);
    await client.query(
      `UPDATE work_items SET status = 'completed', completed_seq = $2, completed_at = $3, outcome = $4::jsonb WHERE id = $1`,
      [lease.workId, seq, now, JSON.stringify({ evidenceId })],
    );
    const evidence = await readProjectEvidence(client, lease.projectId);
    const currentEvidence = evidence.find(({ id }) => id === evidenceId)!;
    // A pretest answer orients its concept and updates no rating (`feedsLearning`).
    if (target.elo_prediction && feedsLearning(currentEvidence)) {
      const state = await readCurrentEloState(client, { projectId: lease.projectId, targetId: target.target_id, targetRevision: target.target_revision, level: target.item.level });
      const roadmap = await client.query<{ revision: string }>(
        `SELECT t->>'revision' AS revision FROM project_roadmaps, jsonb_array_elements(proposal->'targets') t WHERE project_id = $1 AND t->>'id' = $2`, [lease.projectId, target.target_id],
      );
      const elo = applyEloUpdate({ prediction: target.elo_prediction, evidence: currentEvidence, validity: 'active',
        currentTargetRevision: roadmap.rows[0]?.revision ?? target.target_revision, updatedAt: now.toISOString(),
        ...(state ? { ratingState: state } : {}) });
      await client.query('UPDATE exercise_administrations SET elo_update = $2::jsonb, elo_applied_seq = $3 WHERE id = $1', [lease.exerciseId, JSON.stringify(elo), seq]);
    }
    const reconstructed = await scheduleAnswer(client, { projectId: lease.projectId, targetId: target.target_id, revision: target.target_revision, eventId, seq }, policy);
    await client.query(
      `INSERT INTO target_memory_states (project_id, target_id, target_revision, last_event_seq, memory, policy)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb) ON CONFLICT (project_id, target_id, target_revision)
       DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, memory = EXCLUDED.memory, policy = EXCLUDED.policy`,
      [lease.projectId, target.target_id, target.target_revision, seq, JSON.stringify(reconstructed.memory), JSON.stringify(reconstructed.policy)],
    );
    const learning = await calculateProjectLearning(client, lease.projectId, now);
    if (learning) {
      await persistProjectLearning(client, lease.projectId, learning);
      await client.query(`INSERT INTO project_learning_cache (project_id, last_event_seq, learning) VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (project_id) DO UPDATE SET last_event_seq = EXCLUDED.last_event_seq, learning = EXCLUDED.learning`,
      [lease.projectId, seq, JSON.stringify(learning)]);
    }
    await client.query(`INSERT INTO memory_snapshots (id, project_id, exercise_id, event_id, event_seq, target_id, target_revision, memory, policy, learning)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb)`,
    [randomUUID(), lease.projectId, lease.exerciseId, eventId, seq, target.target_id, target.target_revision,
      JSON.stringify(reconstructed.memory), JSON.stringify(reconstructed.policy), JSON.stringify(learning)]);
    const view = await buildExerciseView(client, lease.exerciseId);
    if (!view) throw new Error('The exercise view could not be built.');
    await appendProjectEvent(client, { projectId: lease.projectId, sessionId: target.session_id, eventId,
      type: 'exercise_evaluation_completed', now, refs: { exerciseId: lease.exerciseId, workId: lease.workId, evaluationRunId: lease.runId }, data: view });
    await settleAssessmentRunAfterEvaluation(client, lease.exerciseId, now);
    await startExerciseReturnTurn(client, { exerciseId: lease.exerciseId, trigger: { kind: 'outcome' }, now });
    // D28: the outcome prepares the next exercise of its target, once, even past a failed or held preparation. A pretest answer is a hint
    // of the run, not an outcome of study.
    if (!target.pretest) await requestPreparationAfterOutcome(client, { accountId: lease.accountId, projectId: lease.projectId, targetId: target.target_id, now });
    if (recall.rating !== null && !currentEvidence.afterClarification) {
      await distributeReentryResiduals(client, { exerciseId: lease.exerciseId, now, settings });
    }
    return { result: { status: 'committed', evidenceId, seq }, commit: true };
  });
}

/** A technical failure ends the cycle in `error`: no evidence, no `fail`, and the answer stays untouched. */
export async function failEvaluation(
  pool: Pool,
  lease: EvaluationLease,
  reason: EvaluationFailureReason,
  now: Date,
): Promise<FailureOutcome> {
  return inTransaction<FailureOutcome>(pool, async (client) => {
    const discarded = await lockForCommit(client, lease);
    if (discarded) return { result: discarded, commit: discarded.reason === 'account_inactive' };
    await client.query(
      `UPDATE exercise_administrations SET evaluation_status = 'error', failure_reason = $2, version = version + 1
       WHERE id = $1`,
      [lease.exerciseId, reason],
    );
    await client.query(
      `UPDATE exercise_evaluation_runs SET status = 'error', failure_reason = $2, closed_at = $3 WHERE id = $1`,
      [lease.runId, reason, now],
    );
    const administration = await client.query<{ session_id: string | null }>(
      'SELECT session_id FROM exercise_administrations WHERE id = $1',
      [lease.exerciseId],
    );
    const view = await buildExerciseView(client, lease.exerciseId);
    if (!view) throw new Error('The exercise view could not be built.');
    const event = await appendProjectEvent(client, {
      projectId: lease.projectId,
      type: 'exercise_evaluation_failed',
      sessionId: administration.rows[0]?.session_id ?? null,
      now,
      refs: { exerciseId: lease.exerciseId, workId: lease.workId, evaluationRunId: lease.runId },
      data: view,
    });
    await client.query(
      `UPDATE work_items SET status = 'failed', completed_seq = $2, completed_at = $3, outcome = $4::jsonb WHERE id = $1`,
      [lease.workId, event.seq, now, JSON.stringify({ reason })],
    );
    await settleAssessmentRunAfterEvaluation(client, lease.exerciseId, now);
    await startExerciseReturnTurn(client, { exerciseId: lease.exerciseId, trigger: { kind: 'failure', evaluationRunId: lease.runId }, now });
    return { result: { status: 'recorded', seq: event.seq }, commit: true };
  });
}

export async function listEvaluationAttempts(pool: Pool, runId: string): Promise<readonly ProviderAttemptRecord[]> {
  const result = await pool.query<ProviderAttemptRow>(
    `SELECT id, verification_id, work_id, cycle_id, model_config_id, attempt_number, status, attempt_class, cause,
            validation, unavailability, started_at, completed_at, duration_ms, first_token_ms, provider_status,
            retry_after_ms, request_capabilities, error_message, raw_output, token_usage, cost_usd, cost_provenance, catalog_estimate_usd, provider_reported_usd,
            partial_text, partial_text_at, partial_text_retracted
     FROM provider_attempts WHERE evaluation_run_id = $1 ORDER BY attempt_number`,
    [runId],
  );
  return result.rows.map(mapAttempt);
}

export async function createEvaluationAttempt(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly lease: EvaluationLease;
    readonly modelConfigId: string;
    readonly role: string;
    readonly attemptNumber: number;
    readonly startedAt: Date;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO provider_attempts
       (id, evaluation_run_id, work_id, cycle_id, model_config_id, role, attempt_number, status, started_at, cost_provenance)
     VALUES ($1, $2, $3, $2, $4, $5, $6, 'sending', $7, 'unknown')`,
    [input.providerAttemptId, input.lease.runId, input.lease.workId, input.modelConfigId, input.role,
      input.attemptNumber, input.startedAt],
  );
}

export async function recordEvaluationConfigurationError(
  pool: Pool,
  input: {
    readonly providerAttemptId: string;
    readonly lease: EvaluationLease;
    readonly modelConfigId: string | null;
    readonly role: string;
    readonly attemptNumber: number;
    readonly unavailability: 'reconnect_required' | 'misconfigured' | 'key_missing' | 'key_unreadable' | 'key_wrong' | 'key_check_missing' | 'secret_corrupt';
    readonly message: string;
    readonly now: Date;
  },
): Promise<void> {
  if (!input.modelConfigId) return;
  await pool.query(
    `INSERT INTO provider_attempts
       (id, evaluation_run_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class,
        unavailability, started_at, completed_at, duration_ms, error_message, cost_usd, cost_provenance)
     VALUES ($1, $2, $3, $2, $4, $5, $6, 'configuration_error', 'configuration_error',
             $7, $8, $8, 0, $9, 0, 'not_executed')`,
    [input.providerAttemptId, input.lease.runId, input.lease.workId, input.modelConfigId, input.role,
      input.attemptNumber, input.unavailability, input.now, input.message],
  );
}

export async function recordEvaluationRejections(
  pool: Pool,
  runId: string,
  consecutiveRejections: number,
  waitedMs: number,
  retryAt: Date | null = null,
): Promise<void> {
  await pool.query(
    'UPDATE exercise_evaluation_runs SET consecutive_rejections = $2, waited_ms = $3, retry_at = $4 WHERE id = $1',
    [runId, consecutiveRejections, waitedMs, retryAt],
  );
}

export interface EvaluationProviderWait {
  readonly workId: string;
  readonly afterSeq: number;
  readonly retryAt: Date;
}

/** Active evaluation cycles of a project currently waiting out a certain provider rejection. */
export async function listEvaluationProviderWaits(pool: Pool, projectId: string, now: Date): Promise<readonly EvaluationProviderWait[]> {
  const result = await pool.query<{ work_id: string; after_seq: number; retry_at: Date }>(
    `SELECT r.work_id, w.accepted_seq AS after_seq, r.retry_at
     FROM exercise_evaluation_runs r
     JOIN exercise_administrations e ON e.id = r.exercise_id
     JOIN work_items w ON w.id = r.work_id
     WHERE e.project_id = $1 AND r.status = 'active' AND r.retry_at > $2`,
    [projectId, now],
  );
  return result.rows.map((row) => ({ workId: row.work_id, afterSeq: row.after_seq, retryAt: row.retry_at }));
}

export async function markEvaluationAttemptsUncertain(pool: Pool | PoolClient, runId: string, now: Date): Promise<void> {
  await pool.query(
    `UPDATE provider_attempts SET status = 'uncertain', attempt_class = 'uncertain',
       error_message = 'Worker restarted before a complete provider response was stored.', completed_at = $2,
       cost_usd = NULL, cost_provenance = 'unknown'
     WHERE evaluation_run_id = $1 AND status = 'sending'`,
    [runId, now],
  );
}

/**
 * An execution is alive while the backend connection it recorded is: a row with `completed_at` NULL proves nothing by itself, because a
 * worker that dies leaves it open. This is the test `WorkerSlots.recover` applies, so the two never disagree.
 */
const liveExecution = `EXISTS (SELECT 1 FROM worker_executions e JOIN pg_stat_activity a ON a.pid = e.backend_pid AND a.backend_start = e.backend_started_at
  WHERE e.work_id = w.id AND e.completed_at IS NULL)`;

/**
 * Works left `running` whose owner is gone go back to `accepted`, so the dispatcher delivers them again. Attempts caught mid-call become
 * `uncertain` (they consume the role budget); stored `received` outputs stay and are validated without a new call. A work that a live
 * worker is executing is never touched: taking it over would mark its call uncertain and repeat it while the first result is on its way.
 *
 * `startup` (a worker starting) recovers every work without a live execution. `dead_owner` (the periodic reconciliation) recovers only
 * those whose latest execution died or was interrupted, so a work that stopped on an error of its own is not retried every few seconds.
 * Each work is re-checked under its row lock, the one `acquireEvaluationLease` takes, so a recovery never races a fresh acquisition.
 */
export async function recoverRunningEvaluations(pool: Pool, now: Date, scope: 'startup' | 'dead_owner' = 'startup'): Promise<number> {
  const candidates = await pool.query<{ id: string }>(
    `SELECT w.id FROM work_items w WHERE w.work_type = $1 AND w.status = 'running' AND NOT ${liveExecution}
       AND ($2 = 'startup' OR COALESCE((SELECT e.completed_at IS NULL OR e.outcome = 'interrupted' FROM worker_executions e
         WHERE e.work_id = w.id ORDER BY e.claimed_at DESC, e.id DESC LIMIT 1), true))`,
    [evaluateExerciseWorkType, scope],
  );
  let recovered = 0;
  for (const candidate of candidates.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const work = (await client.query<{ id: string; cycle_id: string }>(
        `SELECT w.id, w.cycle_id FROM work_items w WHERE w.id = $1 AND w.status = 'running' AND NOT ${liveExecution} FOR UPDATE OF w`,
        [candidate.id],
      )).rows[0];
      if (work) {
        await client.query(`UPDATE worker_executions SET completed_at = $2, outcome = 'interrupted' WHERE work_id = $1 AND completed_at IS NULL`, [work.id, now]);
        await markEvaluationAttemptsUncertain(client, work.cycle_id, now);
        await client.query(`UPDATE work_items SET status = 'accepted', queued_at = NULL, lease_token = NULL WHERE id = $1`, [work.id]);
        recovered += 1;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  return recovered;
}

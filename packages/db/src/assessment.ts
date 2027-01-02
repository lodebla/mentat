import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { countCorrectOptions, type ExerciseItem, type MissingPoints } from '@mentat/engine';
import { EXERCISE_CONTESTED_MESSAGE, EXERCISE_SCOPE_MESSAGE, EXERCISE_FAILURE_MESSAGE, EXERCISE_RETRY_LABEL,
  type ExerciseSelectionRecord, type PerceivedDifficultyChoice, type SubmitExerciseAnswerRequest } from '@mentat/contract';
import { atSubmission, closeDifficulty, reportedConfidence, type SubmissionSelfAssessment } from './self-assessment';
import { abandonedTrial } from './abandoned-trial';
import { isProjectArchived, projectArchivedConflict } from './object-lifecycle';
import { recordStudyActivity } from './study-activity';
import { readContestationReferenceStatus } from './reference-cases';
import { afterClarificationNote, dontKnowLabel, MULTIPLE_ANSWERS_INSTRUCTION, OUTCOME_LABELS } from './model-read-texts';

/**
 * Transactional contracts for evaluative work.
 *
 * Every command here runs in ONE short transaction that serialises on the project row (never on the
 * learner), persists command, receipt, fact and sequence together, and enqueues only after COMMIT.
 * Provider calls never happen here. The worker side lives in `evaluation-runs.ts`.
 */

export const evaluateExerciseWorkType = 'evaluate_exercise';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

export type CommandOutcome =
  | { readonly kind: 'accepted'; readonly receipt: JsonObject; readonly queueWorkId: string | null }
  | { readonly kind: 'completed'; readonly receipt: JsonObject; readonly queueWorkId: string | null }
  | { readonly kind: 'stale'; readonly currentVersion: number }
  | { readonly kind: 'conflict'; readonly conflictType: string; readonly factId: string; readonly message: string }
  | { readonly kind: 'invalid_answer'; readonly message: string }
  | { readonly kind: 'invalid_request'; readonly message: string }
  | { readonly kind: 'attachment_refused'; readonly file: string; readonly reason: string; readonly message: string }
  | { readonly kind: 'command_id_reused' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden'; readonly message: string }
  | { readonly kind: 'account_blocked'; readonly error: 'account_deactivated' | 'password_change_required' };

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface CommandScope {
  readonly client: PoolClient;
  readonly accountId: string;
  readonly projectId: string;
  readonly commandId: string;
  readonly commandType: string;
  readonly payload: JsonObject;
  readonly now: Date;
}

async function pendingQueue(client: Queryable, workId: string | null | undefined): Promise<string | null> {
  if (!workId) return null;
  const result = await client.query(
    `SELECT 1 FROM work_items WHERE id = $1 AND status = 'accepted' AND queued_at IS NULL`,
    [workId],
  );
  return result.rowCount === 1 ? workId : null;
}

/**
 * `lockAccountProjects`: the command may write the account's review plan (`ensureReviewPlanInTransaction` locks every project of the
 * account in ID order). It takes those project locks in ID order before its own project's, so two such commands on two projects, or one
 * against a grade that redistributes reviews into its project, wait for each other instead of deadlocking. `FOR NO KEY UPDATE` keeps the
 * key share a grade of another project takes on this one when it writes a review of it.
 */
export async function runCommand(
  pool: Pool,
  input: Omit<CommandScope, 'client'>,
  body: (scope: CommandScope) => Promise<CommandOutcome>,
  options: { readonly lockAccountProjects?: boolean; readonly beforeProjectLock?: (client: PoolClient) => Promise<CommandOutcome | undefined> } = {},
): Promise<CommandOutcome> {
  const client = await pool.connect();
  const scope: CommandScope = { ...input, client };
  try {
    await client.query('BEGIN');
    const eligibility = await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE',
      [input.accountId],
    );
    const account = eligibility.rows[0];
    if (!account || account.deactivated_at) {
      await client.query('ROLLBACK');
      return { kind: 'account_blocked', error: 'account_deactivated' };
    }
    if (account.password_change_required) {
      await client.query('ROLLBACK');
      return { kind: 'account_blocked', error: 'password_change_required' };
    }
    // Serialize only identical account/command identities, including across distinct projects.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
      [`assessment-command:${input.accountId}:${input.commandId}`],
    );
    // A URL import may need a bounded download. Serialise it on the command identity, not the project.
    if (options.beforeProjectLock) {
      const refusal = await options.beforeProjectLock(client);
      if (refusal) {
        await client.query('ROLLBACK');
        return refusal;
      }
    }
    if (options.lockAccountProjects) await client.query('SELECT 1 FROM projects WHERE account_id = $1 ORDER BY id FOR NO KEY UPDATE', [input.accountId]);
    const project = await client.query(
      'SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE',
      [input.projectId, input.accountId],
    );
    if (project.rowCount === 0) {
      await client.query('ROLLBACK');
      return { kind: 'not_found' };
    }
    if (await isProjectArchived(client, input.projectId)) {
      await client.query('ROLLBACK');
      return projectArchivedConflict(input.projectId);
    }

    const prior = await client.query<{
      command_type: string;
      payload: JsonObject;
      receipt: JsonObject;
      project_id: string;
      work_id: string | null;
    }>(
      'SELECT command_type, payload, receipt, project_id, work_id FROM commands WHERE account_id = $1 AND command_id = $2',
      [input.accountId, input.commandId],
    );
    const previous = prior.rows[0];
    if (previous) {
      await client.query('ROLLBACK');
      if (
        previous.command_type !== input.commandType
        || previous.project_id !== input.projectId
        || canonicalJson(previous.payload) !== canonicalJson(input.payload)
      ) {
        return { kind: 'command_id_reused' };
      }
      const queueWorkId = await pendingQueue(pool, previous.work_id);
      return previous.receipt.status === 'completed'
        ? { kind: 'completed', receipt: previous.receipt, queueWorkId }
        : { kind: 'accepted', receipt: previous.receipt, queueWorkId };
    }
    // One commandId is one command of the learner: a command of no project (V03, set_review_duration) may hold it already.
    const learnerCommand = await client.query('SELECT 1 FROM learner_commands WHERE account_id = $1 AND command_id = $2', [input.accountId, input.commandId]);
    if (learnerCommand.rowCount) {
      await client.query('ROLLBACK');
      return { kind: 'command_id_reused' };
    }

    const outcome = await body(scope);
    if (outcome.kind === 'accepted' || outcome.kind === 'completed') await client.query('COMMIT');
    else await client.query('ROLLBACK');
    return outcome;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function storeCommand(scope: CommandScope, receipt: JsonObject, seq: number, workId: string | null): Promise<void> {
  await scope.client.query(
    `INSERT INTO commands (account_id, command_id, command_type, payload, project_id, work_id, seq, receipt, accepted_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9)`,
    [scope.accountId, scope.commandId, scope.commandType, JSON.stringify(scope.payload), scope.projectId, workId, seq,
      JSON.stringify(receipt), scope.now],
  );
}

/** Appends one confirmed fact. The caller MUST hold the project row lock. */
export async function appendProjectEvent(
  client: Queryable,
  input: {
    readonly projectId: string;
    readonly eventId?: string;
    readonly type: string;
    readonly now: Date;
    readonly causedBy?: string | null;
    readonly sessionId?: string | null;
    readonly refs: Record<string, string>;
    readonly data: JsonObject;
    readonly supportDeleted?: boolean;
  },
): Promise<{ readonly seq: number; readonly eventId: string }> {
  const next = await client.query<{ seq: number }>(
    'SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1',
    [input.projectId],
  );
  const seq = Number(next.rows[0]?.seq);
  const eventId = input.eventId ?? randomUUID();
  await client.query(
    `INSERT INTO project_events (project_id, seq, event_id, schema_version, event_type, session_id, occurred_at, caused_by, refs, data, support_deleted)
     VALUES ($1, $2, $3, 1, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10)`,
    [input.projectId, seq, eventId, input.type, input.sessionId ?? null, input.now, input.causedBy ?? null,
      JSON.stringify(input.refs), JSON.stringify(input.data), input.supportDeleted ?? false],
  );
  return { seq, eventId };
}

interface AdministrationRow {
  id: string;
  account_id: string;
  project_id: string;
  session_id: string | null;
  item: unknown;
  target_id: string;
  target_revision: string;
  shown_at: Date;
  version: number;
  evaluation_status: 'awaiting_answer' | 'pending' | 'evaluated' | 'error';
  failure_reason: string | null;
  answer: JsonObject | null;
  confidence: number | null;
  confidence_missing: SubmissionSelfAssessment['confidenceMissing'];
  answered_at: Date | null;
  answer_event_id: string | null;
  difficulty_status: 'pending' | 'recorded' | 'skipped';
  perceived_difficulty: string | null;
  difficulty_skip_reason: string | null;
  difficulty_reported_at: Date | null;
  answer_draft: string | null;
  completes: MissingPoints | null;
  selection_decision?: (Record<string, unknown> & { notes?: string[]; selfAssessment?: 'difficulty' | 'confidence' }) | null;
}

interface ClarificationRow {
  id: string; round: number; question: string; status: 'pending' | 'running' | 'explained' | 'failed';
  explanation: string | null; asked_at: Date; explained_at: Date | null;
}

/** The clarification rounds of one administration, oldest first; `running` is still `pending` to the learner. */
async function clarificationViews(client: Queryable, exerciseId: string): Promise<JsonObject[]> {
  const rounds = await client.query<ClarificationRow>(
    'SELECT id, round, question, status, explanation, asked_at, explained_at FROM exercise_clarifications WHERE exercise_id = $1 ORDER BY round',
    [exerciseId],
  );
  return rounds.rows.map((row) => ({
    clarificationId: row.id, round: row.round, question: row.question,
    status: row.status === 'running' ? 'pending' : row.status,
    ...(row.explanation === null ? {} : { explanation: row.explanation }),
    askedAt: row.asked_at.toISOString(),
    ...(row.explained_at ? { explainedAt: row.explained_at.toISOString() } : {}),
  }));
}

export async function lockAdministration(
  client: PoolClient,
  exerciseId: string,
  projectId: string,
  accountId: string,
): Promise<AdministrationRow | null> {
  const result = await client.query<AdministrationRow>(
    'SELECT * FROM exercise_administrations WHERE id = $1 AND project_id = $2 AND account_id = $3 FOR UPDATE',
    [exerciseId, projectId, accountId],
  );
  return result.rows[0] ?? null;
}

interface LatestRun {
  readonly runId: string;
  readonly workId: string;
}

async function latestRun(client: Queryable, exerciseId: string): Promise<LatestRun | null> {
  const result = await client.query<{ id: string; work_id: string }>(
    'SELECT id, work_id FROM exercise_evaluation_runs WHERE exercise_id = $1 ORDER BY cycle_number DESC LIMIT 1',
    [exerciseId],
  );
  const row = result.rows[0];
  return row ? { runId: row.id, workId: row.work_id } : null;
}

function difficultyView(row: AdministrationRow): JsonObject {
  if (row.difficulty_status === 'recorded') {
    return { status: 'recorded', value: row.perceived_difficulty, reportedAt: row.difficulty_reported_at?.toISOString() };
  }
  if (row.difficulty_status === 'skipped') {
    return { status: 'skipped', reason: row.difficulty_skip_reason, reportedAt: row.difficulty_reported_at?.toISOString() };
  }
  return { status: 'pending' };
}

export function learnerItem(item: ExerciseItem): JsonObject {
  const common = { itemId: item.itemId, version: item.version, type: item.type, level: item.level,
    prompt: item.prompt, estimatedDurationSeconds: item.estimatedDurationSeconds,
    ...(item.snapshotId ? { snapshotId: item.snapshotId } : {}), ...(item.codeExcerpts ? { codeExcerpts: item.codeExcerpts } : {}), ...(item.artifacts ? { artifacts: item.artifacts.map(({ type, goal, semanticSummary, svg }) => ({ type, goal, ...(semanticSummary ? { semanticSummary } : {}), ...(svg ? { svg } : {}) })) } : {}) };
  const option = ({ id, text, codeRef }: { id: string; text: string; codeRef?: unknown }) => ({ id, text, ...(codeRef ? { codeRef } : {}) });
  if (item.type === 'multiple_choice' || item.type === 'true_false') return { ...common, options: item.options.map(option),
    ...(item.type === 'multiple_choice' ? countCorrectOptions(item) > 1
      ? { multiple: true, instruction: MULTIPLE_ANSWERS_INSTRUCTION } : { multiple: false } : {}) };
  if (item.type === 'matching') return { ...common, leftItems: item.leftItems.map(option), rightOptions: item.rightOptions.map(option) };
  if (item.type === 'completion') return { ...common, spaces: item.spaces.map(({ id, options }) => ({ id, ...(options ? { options: options.map(option) } : {}) })) };
  return common;
}

/** The per-phase view of one administration; the same object is published in project events. */
const SELECTION_FIELDS = ['policyVersion', 'targetId', 'targetRevision', 'level', 'recentEvidenceIds', 'learnerRequest', 'requestedBand', 'availability', 'ruleApplied', 'notes', 'candidateItemId', 'candidatePoolItemVersion', 'selectedBand'] as const;
/** The stored decision as the public view shows it: its audit fields only (a decision of an older policy version may carry the chosen item itself). */
function selectionRecordView(decision: Record<string, unknown>): ExerciseSelectionRecord {
  return Object.fromEntries(SELECTION_FIELDS.filter((field) => decision[field] !== undefined).map((field) => [field, decision[field]])) as ExerciseSelectionRecord;
}

export async function buildExerciseView(client: Queryable, exerciseId: string): Promise<JsonObject | null> {
  const found = await client.query<AdministrationRow & { score_predictions: boolean; administered_seq: string | number | null }>(
    `SELECT a.*, p.score_predictions, (SELECT min(e.seq) FROM project_events e WHERE e.project_id = a.project_id AND e.event_type = 'exercise_administered' AND e.refs->>'exerciseId' = a.id::text) AS administered_seq
     FROM exercise_administrations a JOIN projects p ON p.id = a.project_id WHERE a.id = $1`, [exerciseId]);
  const row = found.rows[0];
  if (!row) return null;
  const clarifications = await clarificationViews(client, row.id);
  const common = {
    exerciseId: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    targetId: row.target_id,
    targetRevision: row.target_revision,
    version: row.version,
    ...(row.administered_seq === null ? {} : { administeredSeq: Number(row.administered_seq) }),
    item: learnerItem(row.item as ExerciseItem),
    ...(row.completes ? { completes: { exerciseId: row.completes.exerciseId, keptCriterionIds: [...row.completes.keptCriterionIds], requests: row.completes.missing.map(({ request }) => request) } } : {}),
    ...(clarifications.length > 0 ? { clarifications } : {}),
    ...(row.selection_decision?.notes?.includes('difficulty_band_unavailable') ? { difficultyNotice: 'band_unavailable' } : {}),
    ...(row.selection_decision ? { selection: selectionRecordView(row.selection_decision) } : {}),
    ...(row.score_predictions && row.selection_decision?.selfAssessment ? { selfAssessment: row.selection_decision.selfAssessment } : {}),
  };
  if (row.evaluation_status === 'awaiting_answer' || !row.answer || !row.answered_at) {
    return { ...common, phase: 'awaiting_answer', shownAt: row.shown_at.toISOString(),
      ...(clarifications.some(({ status }) => status === 'pending') ? { subphase: 'clarification' } : {}),
      ...(row.answer_draft === null ? {} : { draft: row.answer_draft }) };
  }
  const run = await latestRun(client, row.id);
  if (!run) throw new Error('An answered exercise has no evaluation run.');
  const confidence = row.score_predictions ? row.confidence ?? row.confidence_missing : reportedConfidence(row) ?? null;
  const submitted = {
    ...common,
    answer: row.answer,
    ...(confidence === null ? {} : { confidence }),
    answeredAt: row.answered_at.toISOString(),
    workId: run.workId,
    evaluationRunId: run.runId,
    difficulty: difficultyView(row),
  };
  if (row.evaluation_status === 'pending') {
    return { ...submitted, phase: row.difficulty_status === 'pending' ? 'difficulty_pending' : 'evaluating' };
  }
  if (row.evaluation_status === 'error') {
    return {
      ...submitted,
      phase: 'error',
      failure: { reason: row.failure_reason ?? 'interrupted', message: EXERCISE_FAILURE_MESSAGE, retryLabel: EXERCISE_RETRY_LABEL },
    };
  }
  const evidence = await client.query<{
    id: string; outcome: string; criteria: unknown; detail: unknown; recall_outcome: string | null; fsrs_rating: number | null;
    recall_rule_version: string | null; scheduler_policy_version: string | null; engine_version: string;
    closed_scorer_version: string | null; reviewer_version: string | null; after_clarification: boolean; created_at: Date; snapshot_id: string | null;
  }>('SELECT * FROM exercise_evidences WHERE exercise_id = $1', [row.id]);
  const stored = evidence.rows[0];
  if (!stored) throw new Error('An evaluated exercise has no evidence.');
  const snapshot = await client.query<{ memory: JsonObject; policy: JsonObject; learning: JsonObject | null; event_id: string; event_seq: number }>(
    `SELECT memory, policy - 'configuration' AS policy, learning, event_id, event_seq FROM memory_snapshots WHERE exercise_id = $1 ORDER BY event_seq DESC LIMIT 1`, [row.id],
  );
  const memory = snapshot.rows[0];
  const contested = (await client.query<{ event_id: string; contested_at: Date; reason: string | null; unrequested_ids: string[] | null; reply: JsonObject | null }>(
    `SELECT c.event_id, c.contested_at, c.reason, c.case_record->'unrequestedCriterionIds' AS unrequested_ids, (
       SELECT CASE r.status WHEN 'answered' THEN jsonb_build_object('status', 'answered', 'message', r.message)
                            WHEN 'failed' THEN jsonb_build_object('status', CASE WHEN r.model_config_id IS NULL THEN 'unavailable' ELSE 'failed' END, 'replyId', r.id)
                            ELSE jsonb_build_object('status', 'pending') END
       FROM exercise_contestation_replies r WHERE r.contestation_id = c.event_id ORDER BY r.attempt DESC LIMIT 1
     ) AS reply FROM evidence_contestations c WHERE c.evidence_id = $1`, [stored.id],
  )).rows[0];
  const away = row.session_id ? await client.query(
    'SELECT 1 FROM tutor_resumptions WHERE session_id = $1 AND suspended_at <= $2 AND $2 <= resumed_at', [row.session_id, stored.created_at]) : { rowCount: 0 };
  return { ...submitted, phase: 'evaluated', solution: row.item, ...(away.rowCount ? { arrivedWhileAway: true } : {}),
    ...(contested ? { contestation: { eventId: contested.event_id, contestedAt: contested.contested_at.toISOString(), reason: contested.reason,
      ...(contested.unrequested_ids ? { unrequestedCriterionIds: contested.unrequested_ids, message: EXERCISE_SCOPE_MESSAGE } : { message: EXERCISE_CONTESTED_MESSAGE }),
      ...(contested.reply ? { reply: contested.reply } : {}),
      ...await readContestationReferenceStatus(client, stored.id) } } : {}),
    ...(memory?.learning ? { learning: memory.learning } : {}),
    ...(memory ? { memory: memory.memory, memorySnapshot: { eventId: memory.event_id, seq: memory.event_seq, memory: memory.memory, policy: memory.policy } } : {}),
    evidence: { evidenceId: stored.id, outcome: stored.outcome, criteria: stored.criteria, detail: stored.detail,
      recallOutcome: stored.recall_outcome, fsrsRating: stored.fsrs_rating, recallRuleVersion: stored.recall_rule_version,
      schedulerPolicyVersion: stored.scheduler_policy_version, engineVersion: stored.engine_version,
      closedScorerVersion: stored.closed_scorer_version, reviewerVersion: stored.reviewer_version,
      afterClarification: stored.after_clarification, ...(stored.snapshot_id ? { snapshotId: stored.snapshot_id } : {}),
      label: row.answer.kind === 'dont_know' ? dontKnowLabel : OUTCOME_LABELS[stored.outcome],
      ...(stored.after_clarification ? { note: afterClarificationNote } : {}) } };
}

export async function readExerciseView(
  pool: Pool,
  accountId: string,
  projectId: string,
  exerciseId: string,
): Promise<JsonObject | null> {
  const owner = await pool.query(
    `SELECT 1 FROM exercise_administrations e
     JOIN projects p ON p.id = e.project_id
     LEFT JOIN LATERAL (
       SELECT transition
       FROM object_lifecycle_events
       WHERE project_id = p.id AND object_type = 'project' AND object_id = p.id::text
       ORDER BY transition_order DESC LIMIT 1
     ) lifecycle ON true
     WHERE e.id = $1 AND e.project_id = $2 AND e.account_id = $3 AND p.account_id = $3
       AND lifecycle.transition IS DISTINCT FROM 'archived'`,
    [exerciseId, projectId, accountId],
  );
  return owner.rowCount === 1 ? buildExerciseView(pool, exerciseId) : null;
}

async function eventSeq(client: Queryable, eventId: string): Promise<number> {
  const result = await client.query<{ seq: number }>('SELECT seq FROM project_events WHERE event_id = $1', [eventId]);
  const row = result.rows[0];
  if (!row) throw new Error('The recorded fact could not be found.');
  return Number(row.seq);
}

export async function recordExerciseAnswer(
  client: PoolClient,
  input: { readonly exercise: AdministrationRow; readonly projectId: string; readonly accountId: string; readonly commandId: string; readonly answer: JsonObject; readonly now: Date; readonly report: SubmissionSelfAssessment },
): Promise<{ workId: string; runId: string; seq: number }> {
  const { exercise, report } = input;
  const ready = report.difficultyReason !== null;
  const workId = randomUUID();
  const runId = randomUUID();
  const eventId = randomUUID();
  const seq = Number((await client.query<{ seq: number }>(
    'SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1',
    [input.projectId],
  )).rows[0]?.seq);
  await client.query(
    `INSERT INTO work_items
       (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, exercise_id, cycle_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [workId, input.accountId, input.commandId, input.projectId, evaluateExerciseWorkType,
      ready ? 'accepted' : 'blocked', seq, input.now, exercise.id, runId],
  );
  await client.query(
    `INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at)
     VALUES ($1, $2, $3, 1, 'active', $4)`,
    [runId, exercise.id, workId, input.now],
  );
  await client.query(
    `UPDATE exercise_administrations SET answer = $2::jsonb, answered_at = $3, answer_event_id = $4,
       evaluation_status = 'pending', version = version + 1,
       difficulty_status = $5, difficulty_skip_reason = $6, difficulty_reported_at = $7, confidence = $8, confidence_missing = $9
     WHERE id = $1`,
    [exercise.id, JSON.stringify(input.answer), input.now, eventId,
      ready ? 'skipped' : 'pending', report.difficultyReason, ready ? input.now : null, report.confidence, report.confidenceMissing],
  );
  const view = await buildExerciseView(client, exercise.id);
  if (!view) throw new Error('The exercise view could not be built.');
  await appendProjectEvent(client, {
    projectId: input.projectId,
    sessionId: exercise.session_id,
    eventId,
    type: 'exercise_answer_submitted',
    now: input.now,
    causedBy: input.commandId,
    refs: { exerciseId: exercise.id, workId, evaluationRunId: runId },
    data: view,
  });
  // A saved answer, «Non lo so» included, is effective study: a lampo or review answer takes the same path.
  await recordStudyActivity(client, {
    projectId: input.projectId, sessionId: exercise.session_id, commandId: input.commandId, kind: 'exercise_answered',
    targetIds: [exercise.target_id], refs: { exerciseId: exercise.id }, now: input.now,
  });
  return { workId, runId, seq };
}

export async function submitExerciseAnswer(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly exerciseId: string;
    readonly answer: JsonObject;
    readonly confidence?: SubmitExerciseAnswerRequest['confidence'];
    /** Returns a message when the answer does not fit the administered item. */
    readonly validateAnswer: (item: unknown) => string | null;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  return runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'submit_exercise_answer',
      payload: { exerciseId: input.exerciseId, answer: input.answer, ...(input.confidence !== undefined ? { confidence: input.confidence } : {}) },
      now: input.now,
    },
    async (scope) => {
      const { client } = scope;
      const exercise = await lockAdministration(client, input.exerciseId, input.projectId, input.accountId);
      if (!exercise) return { kind: 'not_found' };
      if (exercise.answer && exercise.answered_at && exercise.answer_event_id) {
        if (canonicalJson(exercise.answer) !== canonicalJson(input.answer) || reportedConfidence(exercise) !== input.confidence) {
          return {
            kind: 'conflict',
            conflictType: 'exercise_answer_already_submitted',
            factId: exercise.answer_event_id,
            message: 'The submitted answer and its self-assessment cannot be changed.',
          };
        }
        const run = await latestRun(client, exercise.id);
        if (!run) throw new Error('A submitted answer has no evaluation run.');
        const receipt = {
          status: 'accepted',
          commandId: input.commandId,
          projectId: input.projectId,
          refs: { exerciseId: exercise.id, workId: run.workId, evaluationRunId: run.runId },
          workId: run.workId,
          evaluationRunId: run.runId,
          seq: await eventSeq(client, exercise.answer_event_id),
          acceptedAt: exercise.answered_at.toISOString(),
        };
        await storeCommand(scope, receipt, receipt.seq, run.workId);
        return { kind: 'accepted', receipt, queueWorkId: await pendingQueue(client, run.workId) };
      }

      if ((await client.query(`SELECT 1 FROM exercise_administrations a WHERE a.id = $1 AND ${abandonedTrial('a')}`, [exercise.id])).rowCount) {
        return { kind: 'conflict', conflictType: 'assessment_run_concluded', factId: exercise.id, message: 'This question belongs to a concluded assessment; it takes no answer.' };
      }

      const openRound = await client.query<{ id: string }>(
        `SELECT id FROM exercise_clarifications WHERE exercise_id = $1 AND status IN ('pending', 'running')`, [exercise.id],
      );
      if (openRound.rows[0]) {
        return { kind: 'conflict', conflictType: 'clarification_in_progress', factId: openRound.rows[0].id,
          message: 'A clarification of this exercise is still being answered.' };
      }
      const invalid = input.validateAnswer(exercise.item);
      if (invalid) return { kind: 'invalid_answer', message: invalid };
      const report = atSubmission(input.answer.kind === 'dont_know', input.confidence, exercise.selection_decision?.selfAssessment);
      if (!report) return { kind: 'invalid_request', message: 'Puoi stimare il punteggio solo se la prova lo chiede e invii una risposta.' };

      const { workId, runId, seq } = await recordExerciseAnswer(client, { exercise, projectId: input.projectId, accountId: input.accountId, commandId: input.commandId, answer: input.answer, report, now: input.now });
      const receipt = {
        status: 'accepted',
        commandId: input.commandId,
        projectId: input.projectId,
        refs: { exerciseId: exercise.id, workId, evaluationRunId: runId },
        workId,
        evaluationRunId: runId,
        seq,
        acceptedAt: input.now.toISOString(),
      };
      await storeCommand(scope, receipt, seq, workId);
      return { kind: 'accepted', receipt, queueWorkId: report.difficultyReason === null ? null : workId };
    },
  );
}

export async function closeExerciseDifficulty(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly exerciseId: string;
    readonly choice: PerceivedDifficultyChoice;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  return runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'close_exercise_difficulty',
      payload: { exerciseId: input.exerciseId, choice: input.choice },
      now: input.now,
    },
    async (scope) => {
      const { client } = scope;
      const exercise = await lockAdministration(client, input.exerciseId, input.projectId, input.accountId);
      if (!exercise) return { kind: 'not_found' };
      if (!exercise.answer) {
        return {
          kind: 'conflict',
          conflictType: 'exercise_not_answered',
          factId: exercise.id,
          message: 'The answer must be submitted before its difficulty is reported.',
        };
      }
      const run = await latestRun(client, exercise.id);
      if (!run) throw new Error('A submitted answer has no evaluation run.');

      const report = closeDifficulty(input.choice);
      if (exercise.difficulty_status !== 'pending') {
        const same = exercise.difficulty_status === report.status && exercise.perceived_difficulty === report.value
          && exercise.difficulty_skip_reason === report.reason;
        if (!same) {
          const closing = await client.query<{ event_id: string }>(
            `SELECT event_id FROM project_events
             WHERE project_id = $1 AND event_type = 'exercise_difficulty_closed' AND refs->>'exerciseId' = $2
             ORDER BY seq LIMIT 1`,
            [input.projectId, exercise.id],
          );
          return {
            kind: 'conflict',
            conflictType: 'perceived_difficulty_already_closed',
            factId: closing.rows[0]?.event_id ?? exercise.answer_event_id ?? exercise.id,
            message: 'The perceived difficulty is already closed and cannot be changed.',
          };
        }
        const seq = await latestDifficultySeq(client, input.projectId, exercise);
        const receipt = completedReceipt(input, { exerciseId: exercise.id, workId: run.workId }, seq);
        await storeCommand(scope, receipt, seq, run.workId);
        return { kind: 'completed', receipt, queueWorkId: await pendingQueue(client, run.workId) };
      }

      await client.query(
        `UPDATE exercise_administrations SET difficulty_status = $2, perceived_difficulty = $3,
           difficulty_skip_reason = $4, difficulty_reported_at = $5, version = version + 1
         WHERE id = $1`,
        [exercise.id, report.status, report.value, report.reason, input.now],
      );
      // Closing the metadata and enabling the work are ONE atomic step.
      await client.query(
        `UPDATE work_items SET status = 'accepted' WHERE id = $1 AND status = 'blocked'`,
        [run.workId],
      );
      const view = await buildExerciseView(client, exercise.id);
      if (!view) throw new Error('The exercise view could not be built.');
      const event = await appendProjectEvent(client, {
        projectId: input.projectId,
        sessionId: exercise.session_id,
        type: 'exercise_difficulty_closed',
        now: input.now,
        causedBy: input.commandId,
        refs: { exerciseId: exercise.id, workId: run.workId, evaluationRunId: run.runId },
        data: view,
      });
      const receipt = completedReceipt(input, { exerciseId: exercise.id, workId: run.workId }, event.seq);
      await storeCommand(scope, receipt, event.seq, run.workId);
      return { kind: 'completed', receipt, queueWorkId: run.workId };
    },
  );
}

async function latestDifficultySeq(client: Queryable, projectId: string, exercise: AdministrationRow): Promise<number> {
  const closing = await client.query<{ seq: number }>(
    `SELECT seq FROM project_events
     WHERE project_id = $1 AND event_type = 'exercise_difficulty_closed' AND refs->>'exerciseId' = $2
     ORDER BY seq LIMIT 1`,
    [projectId, exercise.id],
  );
  if (closing.rows[0]) return Number(closing.rows[0].seq);
  if (!exercise.answer_event_id) throw new Error('The closing fact could not be found.');
  return eventSeq(client, exercise.answer_event_id);
}

export function completedReceipt(
  input: { readonly commandId: string; readonly projectId: string; readonly now: Date },
  refs: Record<string, string>,
  seq: number,
): JsonObject {
  return {
    status: 'completed',
    commandId: input.commandId,
    projectId: input.projectId,
    refs,
    seq,
    completedAt: input.now.toISOString(),
  };
}

export async function retryExerciseEvaluation(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly exerciseId: string;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  return runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'retry_exercise_evaluation',
      payload: { exerciseId: input.exerciseId },
      now: input.now,
    },
    async (scope) => {
      const { client } = scope;
      const exercise = await lockAdministration(client, input.exerciseId, input.projectId, input.accountId);
      if (!exercise) return { kind: 'not_found' };
      if (!exercise.answer) {
        return {
          kind: 'conflict',
          conflictType: 'exercise_not_answered',
          factId: exercise.id,
          message: 'There is no submitted answer to evaluate.',
        };
      }
      const run = await latestRun(client, exercise.id);
      if (!run) throw new Error('A submitted answer has no evaluation run.');

      if (exercise.evaluation_status === 'evaluated') {
        // The evidence is already committed: reuse it, never call the provider again.
        const evidence = await client.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE exercise_id = $1', [exercise.id]);
        const evidenceId = evidence.rows[0]?.id;
        const completion = await client.query<{ seq: number }>(
          `SELECT seq FROM project_events
           WHERE project_id = $1 AND event_type = 'exercise_evaluation_completed' AND refs->>'exerciseId' = $2
           ORDER BY seq DESC LIMIT 1`,
          [input.projectId, exercise.id],
        );
        if (!evidenceId || !completion.rows[0]) throw new Error('An evaluated exercise has no evidence.');
        const seq = Number(completion.rows[0].seq);
        const receipt = completedReceipt(input, { exerciseId: exercise.id, evidenceId }, seq);
        await storeCommand(scope, receipt, seq, run.workId);
        return { kind: 'completed', receipt, queueWorkId: null };
      }

      if (exercise.evaluation_status === 'pending') {
        // One active cycle at a time: report the one already running.
        const start = await latestSubmissionSeq(client, input.projectId, exercise);
        const receipt = acceptedReceipt(input, exercise.id, run, start, input.now);
        await storeCommand(scope, receipt, start, run.workId);
        return { kind: 'accepted', receipt, queueWorkId: await pendingQueue(client, run.workId) };
      }

      const cycle = await client.query<{ next: number }>(
        'SELECT COALESCE(max(cycle_number), 0) + 1 AS next FROM exercise_evaluation_runs WHERE work_id = $1',
        [run.workId],
      );
      const runId = randomUUID();
      await client.query(
        `INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at)
         VALUES ($1, $2, $3, $4, 'active', $5)`,
        [runId, exercise.id, run.workId, Number(cycle.rows[0]?.next), input.now],
      );
      await client.query(
        `UPDATE work_items SET status = 'accepted', queued_at = NULL, completed_at = NULL, completed_seq = NULL,
           outcome = NULL, lease_token = NULL, cycle_id = $2
         WHERE id = $1`,
        [run.workId, runId],
      );
      await client.query(
        `UPDATE exercise_administrations SET evaluation_status = 'pending', failure_reason = NULL, version = version + 1
         WHERE id = $1`,
        [exercise.id],
      );
      const view = await buildExerciseView(client, exercise.id);
      if (!view) throw new Error('The exercise view could not be built.');
      const event = await appendProjectEvent(client, {
        projectId: input.projectId,
        sessionId: exercise.session_id,
        type: 'exercise_evaluation_retried',
        now: input.now,
        causedBy: input.commandId,
        refs: { exerciseId: exercise.id, workId: run.workId, evaluationRunId: runId },
        data: view,
      });
      const receipt = acceptedReceipt(input, exercise.id, { runId, workId: run.workId }, event.seq, input.now);
      await storeCommand(scope, receipt, event.seq, run.workId);
      return { kind: 'accepted', receipt, queueWorkId: run.workId };
    },
  );
}

async function latestSubmissionSeq(client: Queryable, projectId: string, exercise: AdministrationRow): Promise<number> {
  const result = await client.query<{ seq: number }>(
    `SELECT seq FROM project_events
     WHERE project_id = $1 AND refs->>'exerciseId' = $2
       AND event_type IN ('exercise_answer_submitted', 'exercise_evaluation_retried')
     ORDER BY seq DESC LIMIT 1`,
    [projectId, exercise.id],
  );
  if (!result.rows[0]) throw new Error('The evaluation start fact could not be found.');
  return Number(result.rows[0].seq);
}

function acceptedReceipt(
  input: { readonly commandId: string; readonly projectId: string },
  exerciseId: string,
  run: LatestRun,
  seq: number,
  acceptedAt: Date,
): JsonObject {
  return {
    status: 'accepted',
    commandId: input.commandId,
    projectId: input.projectId,
    refs: { exerciseId, workId: run.workId, evaluationRunId: run.runId },
    workId: run.workId,
    evaluationRunId: run.runId,
    seq,
    acceptedAt: acceptedAt.toISOString(),
  };
}

/**
 * Reserves review time against the learner's single daily budget, across projects, in the caller's transaction (which holds the project
 * lock). The only shared row is the learner's day: one conditional UPDATE, so concurrent reservations never exceed the budget and never
 * wait on a provider call. Appends `review_budget_reserved`; a day that cannot hold the time is the `review_budget_exceeded` conflict.
 */
export async function reserveReviewSeconds(
  client: PoolClient,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly day: string;
    readonly seconds: number;
    readonly budgetSeconds: number;
    readonly now: Date;
  },
): Promise<{ readonly conflict: CommandOutcome } | { readonly reservationId: string; readonly seq: number; readonly budgetId: string }> {
  await client.query(
    `INSERT INTO learner_review_budgets (id, account_id, budget_day, budget_seconds)
     VALUES ($1, $2, $3::date, $4) ON CONFLICT (account_id, budget_day) DO NOTHING`,
    [randomUUID(), input.accountId, input.day, input.budgetSeconds],
  );
  const updated = await client.query<{ id: string; budget_seconds: number; reserved_seconds: number }>(
    `UPDATE learner_review_budgets
     SET budget_seconds = $3, reserved_seconds = reserved_seconds + $4
     WHERE account_id = $1 AND budget_day = $2::date AND reserved_seconds + $4 <= $3
     RETURNING id, budget_seconds, reserved_seconds`,
    [input.accountId, input.day, input.budgetSeconds, input.seconds],
  );
  const budget = updated.rows[0];
  if (!budget) {
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM learner_review_budgets WHERE account_id = $1 AND budget_day = $2::date',
      [input.accountId, input.day],
    );
    return {
      conflict: {
        kind: 'conflict',
        conflictType: 'review_budget_exceeded',
        factId: existing.rows[0]?.id ?? input.accountId,
        message: 'The learner review budget for that day cannot hold the requested time.',
      },
    };
  }
  const reservationId = randomUUID();
  await client.query(
    `INSERT INTO review_budget_reservations (id, budget_id, account_id, project_id, command_id, seconds, reserved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [reservationId, budget.id, input.accountId, input.projectId, input.commandId, input.seconds, input.now],
  );
  const event = await appendProjectEvent(client, {
    projectId: input.projectId,
    type: 'review_budget_reserved',
    now: input.now,
    causedBy: input.commandId,
    refs: { budgetId: budget.id, reservationId },
    data: {
      budgetId: budget.id,
      reservationId,
      projectId: input.projectId,
      day: input.day,
      seconds: input.seconds,
      budgetSeconds: Number(budget.budget_seconds),
      reservedSeconds: Number(budget.reserved_seconds),
      remainingSeconds: Number(budget.budget_seconds) - Number(budget.reserved_seconds),
    },
  });
  return { reservationId, seq: event.seq, budgetId: budget.id };
}

/** The public `reserve_review_budget` command: one reservation, outside any review plan. */
export async function reserveReviewBudget(
  pool: Pool,
  input: {
    readonly accountId: string;
    readonly projectId: string;
    readonly commandId: string;
    readonly day: string;
    readonly seconds: number;
    readonly budgetSeconds: number;
    readonly now: Date;
  },
): Promise<CommandOutcome> {
  return runCommand(
    pool,
    {
      accountId: input.accountId,
      projectId: input.projectId,
      commandId: input.commandId,
      commandType: 'reserve_review_budget',
      payload: { day: input.day, seconds: input.seconds },
      now: input.now,
    },
    async (scope) => {
      const reserved = await reserveReviewSeconds(scope.client, input);
      if ('conflict' in reserved) return reserved.conflict;
      const receipt = completedReceipt(input, { budgetId: reserved.budgetId, reservationId: reserved.reservationId }, reserved.seq);
      await storeCommand(scope, receipt, reserved.seq, null);
      return { kind: 'completed', receipt, queueWorkId: null };
    },
  );
}

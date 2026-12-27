import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { appendProjectEvent, buildExerciseView, completedReceipt, reserveReviewSeconds, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { administerExerciseInTransaction } from './exercise-administration';
import { answerDontKnowForSwitch, lockActiveSessionForSwitch, readProjectSessionFocus, suspendLearningSession } from './learning-sessions';
import { resumeTutorSession, supersedeActiveTutorTurns } from './tutor-conversation';
import { accountPlanDay, ensureReviewPlan, publicReviewItem, readCurrentReviewPlan, readCurrentReviewPlanVersion, readReviewBudgetSeconds, reviewSessionSummary, type ReviewPlanSettings, type StoredReviewItem } from './review-plan';
import { firstServedItem, reviewExplainAgain, reviewItemExplainAgain } from './review-explain-again';
import { HISTORY_TOOL_TEXTS, OUTCOME_LABELS } from './model-read-texts';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

export interface ReviewRow {
  id: string;
  project_id: string;
  plan_day: string;
  status: 'proposed' | 'started' | 'completed' | 'superseded';
  items: StoredReviewItem[];
  estimated_seconds: number;
  version: number;
  position: number;
  session_id: string | null;
  interrupted_session_id: string | null;
  end_reason: 'plan_completed' | 'no_item_fits' | null;
  mode: 'ordinary' | 'quick' | 'voluntary';
  budget_seconds: number | null;
  budget_exceeded: boolean;
  parent_review_id: string | null;
}

export const reviewColumns = `id, project_id, plan_day::text AS plan_day, status, items, estimated_seconds, version, position, session_id,
  interrupted_session_id, end_reason, mode, budget_seconds, budget_exceeded, parent_review_id`;

type ExerciseView = JsonObject & { exerciseId: string; targetId: string; targetRevision: string; phase: string; contestation?: unknown; evidence?: { recallOutcome?: string | null; afterClarification: boolean } };

/** How a planned item stands, in words the session shows: an outcome that does not measure is never counted as verified. */
function itemState(review: ReviewRow, index: number, item: StoredReviewItem, exercise: ExerciseView | undefined) {
  if (!exercise) return review.status === 'started' && index >= review.position ? 'pending' : 'not_done';
  switch (exercise.phase) {
    case 'awaiting_answer': return 'current';
    case 'difficulty_pending':
    case 'evaluating': return 'evaluating';
    case 'evaluated':
      if (exercise.contestation || exercise.evidence?.afterClarification) return 'not_measured';
      return item.recallOnly && exercise.evidence?.recallOutcome === 'not_measured' ? 'not_measured' : 'verified';
    default: return 'not_measured';
  }
}

async function reviewExercises(client: Queryable, sessionId: string): Promise<ExerciseView[]> {
  const administrations = await client.query<{ id: string }>('SELECT id FROM exercise_administrations WHERE session_id = $1 ORDER BY shown_at, id', [sessionId]);
  const views: ExerciseView[] = [];
  for (const { id } of administrations.rows) {
    const view = await buildExerciseView(client, id);
    if (view) views.push(view as ExerciseView);
  }
  return views;
}

async function buildReviewView(client: Queryable, review: ReviewRow, now: Date): Promise<JsonObject | null> {
  if (!review.session_id || (review.status !== 'started' && review.status !== 'completed')) return null;
  const exercises = await reviewExercises(client, review.session_id);
  const exerciseOf = (item: StoredReviewItem) => exercises.findLast((exercise) => exercise.targetId === item.targetId && exercise.targetRevision === item.targetRevision);
  const current = review.status === 'started' && review.position > 0 ? exerciseOf(review.items[review.position - 1]!) : undefined;
  const interrupted = review.interrupted_session_id
    ? (await client.query<{ id: string; node_id: string }>("SELECT id, node_id FROM learning_sessions WHERE id = $1 AND kind = 'study'", [review.interrupted_session_id])).rows[0]
    : undefined;
  return {
    reviewId: review.id,
    sessionId: review.session_id,
    mode: review.mode,
    planDay: review.plan_day,
    status: review.status,
    version: Number(review.version),
    position: Number(review.position),
    estimatedSeconds: Number(review.estimated_seconds),
    currentExerciseId: current?.exerciseId ?? null,
    endReason: review.end_reason,
    items: review.items.map((item, index) => {
      const exercise = exerciseOf(item);
      return { ...publicReviewItem(item), state: itemState(review, index, item, exercise), exerciseId: exercise?.exerciseId ?? null };
    }),
    resumeSession: interrupted ? { sessionId: interrupted.id, nodeId: interrupted.node_id } : null,
    explainAgain: await reviewExplainAgain(client, review, now),
  };
}

/** The project's review session the snapshot shows: the active one, otherwise the latest started; its offer as of `now`. */
export async function readProjectReviewView(client: Queryable, projectId: string, now: Date): Promise<JsonObject | null> {
  const review = await client.query<ReviewRow>(
    `SELECT ${reviewColumns} FROM reviews r
     WHERE r.project_id = $1 AND r.status IN ('started', 'completed') AND r.session_id IS NOT NULL
     ORDER BY EXISTS (SELECT 1 FROM learning_sessions s WHERE s.id = r.session_id AND s.status = 'active') DESC, r.started_at DESC, r.id DESC
     LIMIT 1`, [projectId],
  );
  return review.rows[0] ? buildReviewView(client, review.rows[0], now) : null;
}

/** The review a session runs, as of `now`: what the Tutor is told between its trials (V05). */
export async function readSessionReviewView(client: Queryable, sessionId: string, now: Date): Promise<JsonObject | null> {
  const review = await client.query<ReviewRow>(`SELECT ${reviewColumns} FROM reviews WHERE session_id = $1`, [sessionId]);
  return review.rows[0] ? buildReviewView(client, review.rows[0], now) : null;
}

export async function lockReview(client: PoolClient, reviewId: string): Promise<ReviewRow | null> {
  return (await client.query<ReviewRow>(`SELECT ${reviewColumns} FROM reviews WHERE id = $1 FOR UPDATE`, [reviewId])).rows[0] ?? null;
}

/**
 * Administers the first planned item from `fromIndex` that Exercises can serve now within the time the review still holds (the items
 * `firstServedItem` passes over are left undone; the target check runs under the project's lock). Returns the index administered, or null
 * when nothing fits any more. A trial that opens wins over a Tutor turn still answering between the trials: the turn is closed without an
 * answer, so nothing is published while the trial is open, and the learner's message can be retried after it (FIXV05).
 */
async function administerNextItem(scope: CommandScope, review: ReviewRow, sessionId: string, fromIndex: number): Promise<{ index: number; exerciseId: string } | null> {
  const served = await firstServedItem(scope.client, review, sessionId, fromIndex, async (item, remainingSeconds) => {
    const outcome = await administerExerciseInTransaction(scope, {
      accountId: scope.accountId, projectId: scope.projectId, commandId: scope.commandId, targetId: item.targetId, level: item.level,
      now: scope.now, sessionId, review: { maxDurationSeconds: remainingSeconds, targetRevision: item.targetRevision }, causedBy: scope.commandId,
    }, false);
    if (outcome.kind === 'completed') return String((outcome.receipt.refs as Record<string, string>).exerciseId);
    if (outcome.kind !== 'conflict') throw new Error(`A review administration cannot end as ${outcome.kind}.`);
    return null;
  });
  if (!served) return null;
  await supersedeActiveTutorTurns(scope.client, scope.projectId, scope.now);
  return { index: served.index, exerciseId: served.value };
}

/** Records where the review stands after an administration: its next item, or its end (the plan done, or nothing eligible fitting the time left). */
async function settleAdvance(scope: CommandScope, review: ReviewRow, sessionId: string, next: { index: number; exerciseId: string } | null): Promise<{ readonly exerciseId: string | null; readonly completed: boolean }> {
  if (next) {
    await scope.client.query('UPDATE reviews SET position = $2, version = version + 1 WHERE id = $1', [review.id, next.index + 1]);
    // The reduced map highlights the concept of the current review.
    await scope.client.query('UPDATE learning_sessions SET node_id = $2 WHERE id = $1', [sessionId, review.items[next.index]!.conceptId]);
    return { exerciseId: next.exerciseId, completed: false };
  }
  const administered = new Set((await scope.client.query<{ target_id: string; target_revision: string }>(
    'SELECT DISTINCT target_id, target_revision FROM exercise_administrations WHERE session_id = $1', [sessionId],
  )).rows.map((row) => `${row.target_id}@${row.target_revision}`));
  const endReason = review.items.every((item) => administered.has(`${item.targetId}@${item.targetRevision}`)) ? 'plan_completed' : 'no_item_fits';
  await scope.client.query(
    "UPDATE reviews SET status = 'completed', position = $2, version = version + 1, completed_at = $3, end_reason = $4 WHERE id = $1",
    [review.id, review.items.length, scope.now, endReason],
  );
  return { exerciseId: null, completed: true };
}

/** Moves the review to its next item, or closes it: the end of the plan, or no eligible item fitting the time left. */
export async function advanceReview(scope: CommandScope, review: ReviewRow, sessionId: string, fromIndex: number): Promise<{ readonly exerciseId: string | null; readonly completed: boolean }> {
  return settleAdvance(scope, review, sessionId, await administerNextItem(scope, review, sessionId, fromIndex));
}

/**
 * The first trial of a review session just started (ordinary, quick or continuation). When the item Exercises would serve deserves
 * «Spiegami di nuovo questo», its administration is undone and the review waits before it with the offer (`offered`): «Prossimo
 * ripasso» presents it, as it presents any later trial while the offer stands. Nothing is skipped, graded or completed by the offer.
 */
export async function beginReview(scope: CommandScope, review: ReviewRow, sessionId: string): Promise<{ readonly exerciseId: string | null; readonly completed: boolean; readonly offered: boolean }> {
  await scope.client.query('SAVEPOINT review_first_trial');
  const next = await administerNextItem(scope, review, sessionId, 0);
  const item = next ? review.items[next.index]! : undefined;
  if (next && item && await reviewItemExplainAgain(scope.client, scope.projectId, item, scope.now)) {
    await scope.client.query('ROLLBACK TO SAVEPOINT review_first_trial');
    await scope.client.query('UPDATE reviews SET position = $2, version = version + 1 WHERE id = $1', [review.id, next.index]);
    await scope.client.query('UPDATE learning_sessions SET node_id = $2 WHERE id = $1', [sessionId, item.conceptId]);
    return { exerciseId: null, completed: false, offered: true };
  }
  await scope.client.query('RELEASE SAVEPOINT review_first_trial');
  return { ...await settleAdvance(scope, review, sessionId, next), offered: false };
}

export async function appendReviewEvent(scope: CommandScope, reviewId: string, type: 'review_started' | 'review_advanced' | 'review_completed', refs: Record<string, string>) {
  const review = await lockReview(scope.client, reviewId);
  const view = review ? await buildReviewView(scope.client, review, scope.now) : null;
  if (!view) throw new Error('The review disappeared while recording its progress.');
  return appendProjectEvent(scope.client, {
    projectId: scope.projectId, sessionId: String(view.sessionId), type, now: scope.now, causedBy: scope.commandId,
    refs: { reviewId, sessionId: String(view.sessionId), ...refs }, data: view,
  });
}

/** The persistent fact of a session started: the ordinary plan's start, the quick session's, or a voluntary continuation's. */
export async function appendReviewSessionFact(scope: CommandScope, reviewId: string, type: 'review_session_started' | 'review_continuation_started', refs: Record<string, string>) {
  const summary = await reviewSessionSummary(scope.client, reviewId);
  if (!summary) throw new Error('The review session disappeared while recording its start.');
  return appendProjectEvent(scope.client, {
    projectId: scope.projectId, sessionId: String(summary.sessionId), type, now: scope.now, causedBy: scope.commandId,
    refs: { reviewId, sessionId: String(summary.sessionId), ...refs }, data: { ...summary, status: 'active' },
  });
}

/** Records the outcome of a start that touched the review (a switch, a new session) and its receipt. */
export async function completeStart(scope: CommandScope, refs: Record<string, string>, seq: number, queueWorkId: string | null, extra: JsonObject = {}): Promise<CommandOutcome> {
  const receipt = { ...completedReceipt(scope, refs, seq), ...extra };
  await storeCommand(scope, receipt, seq, null);
  return { kind: 'completed', receipt, queueWorkId };
}

/**
 * «Inizia il ripasso» of this project from today's plan, as one command: the atomic switch from the active session (its open exercise is
 * left only through the explicit «Non lo so»), the reservation on the learner's day budget, a review session and its first planned item.
 * A review already started today is reopened, never duplicated; a completed one is not reopened.
 */
export async function startReview(
  pool: Pool,
  input: {
    readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly expectedPlanVersion: number;
    readonly dontKnowExerciseId?: string; readonly now: Date; readonly settings: ReviewPlanSettings;
  },
): Promise<CommandOutcome> {
  // The plan is brought up to date in its own transaction first: the start reads the version the learner can see.
  await ensureReviewPlan(pool, { accountId: input.accountId, now: input.now, settings: input.settings });
  const payload = { expectedPlanVersion: input.expectedPlanVersion, ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}) };
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'start_review', payload, now: input.now }, async (scope) => {
    const { client } = scope;
    // The day of the plan the learner sees: a start that read the clock before midnight acts on the plan published since.
    const planDay = (await readCurrentReviewPlan(client, input.accountId))?.planDay ?? (await accountPlanDay(client, input.accountId, input.now)).planDay;
    const taken = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews WHERE project_id = $1 AND plan_day = $2::date AND mode = 'ordinary' AND status IN ('started', 'completed') FOR UPDATE`, [input.projectId, planDay],
    )).rows[0];
    if (taken?.status === 'completed') {
      return { kind: 'conflict', conflictType: 'review_completed', factId: taken.id, message: 'Today’s review of this project is done.' };
    }
    if (taken?.session_id) return reopenReview(scope, taken, taken.session_id, input.dontKnowExerciseId);

    const version = await readCurrentReviewPlanVersion(client, input.accountId);
    if (version === null) return { kind: 'conflict', conflictType: 'review_not_planned', factId: input.projectId, message: 'Today’s plan proposes no review for this project.' };
    if (version !== input.expectedPlanVersion) return { kind: 'stale', currentVersion: version };
    const proposal = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews
       WHERE project_id = $3 AND status = 'proposed' AND plan_id = (SELECT id FROM review_plans WHERE account_id = $1 AND version = $2)`,
      [input.accountId, version, input.projectId],
    )).rows[0];
    if (!proposal) return { kind: 'conflict', conflictType: 'review_not_planned', factId: input.projectId, message: 'Today’s plan proposes no review for this project.' };

    const locked = await lockActiveSessionForSwitch(client, input.projectId, input.dontKnowExerciseId);
    if ('conflict' in locked) return locked.conflict;
    // The claim: a recalculation that superseded the proposal meanwhile wins, and the learner sees the new version.
    const claimed = await client.query("UPDATE reviews SET status = 'started', started_at = $2 WHERE id = $1 AND status = 'proposed'", [proposal.id, input.now]);
    if (!claimed.rowCount) return { kind: 'stale', currentVersion: (await readCurrentReviewPlanVersion(client, input.accountId)) ?? version };
    const reserved = Number(proposal.estimated_seconds) > 0
      ? await reserveReviewSeconds(client, {
        accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, day: planDay, seconds: Number(proposal.estimated_seconds),
        budgetSeconds: await readReviewBudgetSeconds(client, input.accountId, input.settings), now: input.now,
      })
      : null;
    if (reserved && 'conflict' in reserved) return reserved.conflict;

    let dontKnowWorkId: string | null = null;
    if (locked.openExerciseId) {
      const answered = await answerDontKnowForSwitch(client, { openExerciseId: locked.openExerciseId, projectId: input.projectId, accountId: input.accountId, commandId: input.commandId, now: input.now });
      if ('conflict' in answered) return answered.conflict;
      dontKnowWorkId = answered.workId;
    }
    const previous = locked.previous;
    if (previous) await suspendLearningSession(client, previous.id, input.projectId, input.now);
    const project = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [input.projectId]);
    const activationVersion = Number(project.rows[0]!.activation_version) + 1;
    const sessionId = randomUUID();
    await client.query(
      `INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, kind, activation_version, started_at, activated_at)
       VALUES ($1, $2, $3, $4, 'active', 'review', $5, $6, $6)`,
      [sessionId, input.accountId, input.projectId, proposal.items[0]!.conceptId, activationVersion, input.now],
    );
    await client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [input.projectId, activationVersion]);
    // «Riprendi la sessione su X» offers the study session the review interrupted.
    await client.query(
      `UPDATE reviews SET session_id = $2, interrupted_session_id = $3, reservation_id = $4,
         budget_seconds = (SELECT budget_seconds FROM review_plans WHERE account_id = $5 AND version = $6) WHERE id = $1`,
      [proposal.id, sessionId, previous?.kind === 'study' ? previous.id : null, reserved?.reservationId ?? null, input.accountId, version],
    );
    const switchRefs = { projectId: input.projectId, sessionId, ...(previous ? { previousSessionId: previous.id } : {}) };
    await appendProjectEvent(client, {
      projectId: input.projectId, sessionId, type: 'session_switched', now: input.now, causedBy: input.commandId, refs: switchRefs,
      data: await readProjectSessionFocus(client, input.projectId),
    });
    const review = (await lockReview(client, proposal.id))!;
    const advanced = await beginReview(scope, review, sessionId);
    const started = await appendReviewEvent(scope, proposal.id, 'review_started', advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {});
    await appendReviewSessionFact(scope, proposal.id, 'review_session_started', advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {});
    if (advanced.completed) await appendReviewEvent(scope, proposal.id, 'review_completed', {});
    return completeStart(scope, {
      reviewId: proposal.id, sessionId, ...(advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {}), ...(previous ? { previousSessionId: previous.id } : {}),
    }, started.seq, dontKnowWorkId);
  });
}

/** The review already started today: its session again, through the same switch; nothing new when it is already the active one. */
export async function reopenReview(scope: CommandScope, review: ReviewRow, sessionId: string, dontKnowExerciseId: string | undefined, extra: JsonObject = {}): Promise<CommandOutcome> {
  const { client } = scope;
  const session = await client.query<{ status: 'active' | 'suspended'; suspended_at: Date | null }>('SELECT status, suspended_at FROM learning_sessions WHERE id = $1 FOR UPDATE', [sessionId]);
  if (session.rows[0]?.status === 'active') {
    // Another tab started it a moment ago: the same session, with the fact that started it.
    const startedFact = await client.query<{ seq: number }>(
      "SELECT seq FROM project_events WHERE project_id = $1 AND event_type = 'review_started' AND refs->>'reviewId' = $2 ORDER BY seq LIMIT 1", [scope.projectId, review.id],
    );
    return completeStart(scope, { reviewId: review.id, sessionId }, Number(startedFact.rows[0]!.seq), null, extra);
  }
  const locked = await lockActiveSessionForSwitch(client, scope.projectId, dontKnowExerciseId);
  if ('conflict' in locked) return locked.conflict;
  let dontKnowWorkId: string | null = null;
  if (locked.openExerciseId) {
    const answered = await answerDontKnowForSwitch(client, { openExerciseId: locked.openExerciseId, projectId: scope.projectId, accountId: scope.accountId, commandId: scope.commandId, now: scope.now });
    if ('conflict' in answered) return answered.conflict;
    dontKnowWorkId = answered.workId;
  }
  if (locked.previous) await suspendLearningSession(client, locked.previous.id, scope.projectId, scope.now);
  // «Riprendi la sessione su X» offers the study session this reopening interrupted.
  if (locked.previous?.kind === 'study') await client.query('UPDATE reviews SET interrupted_session_id = $2 WHERE id = $1', [review.id, locked.previous.id]);
  const project = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [scope.projectId]);
  const activationVersion = Number(project.rows[0]!.activation_version) + 1;
  await client.query(
    "UPDATE learning_sessions SET status = 'active', activation_version = $2, activated_at = $3, suspended_at = NULL WHERE id = $1",
    [sessionId, activationVersion, scope.now],
  );
  await client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [scope.projectId, activationVersion]);
  // T21: the common resumption of a session (separator, stale turns closed, queued messages read), with the review's silence.
  await resumeTutorSession(client, { projectId: scope.projectId, accountId: scope.accountId, sessionId, suspendedAt: session.rows[0]?.suspended_at ?? null, activationVersion, now: scope.now, kind: 'review' });
  const switched = await appendProjectEvent(client, {
    projectId: scope.projectId, sessionId, type: 'session_switched', now: scope.now, causedBy: scope.commandId,
    refs: { projectId: scope.projectId, sessionId, ...(locked.previous ? { previousSessionId: locked.previous.id } : {}) },
    data: await readProjectSessionFocus(client, scope.projectId),
  });
  return completeStart(scope, { reviewId: review.id, sessionId, ...(locked.previous ? { previousSessionId: locked.previous.id } : {}) }, switched.seq, dontKnowWorkId, extra);
}

/** «Prossimo ripasso»: the next planned item once the current one is answered, or the end of the review. */
export async function nextReview(
  pool: Pool,
  input: { readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly reviewId: string; readonly expectedVersion: number; readonly now: Date },
): Promise<CommandOutcome> {
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'next_review', payload: { reviewId: input.reviewId, expectedVersion: input.expectedVersion }, now: input.now }, async (scope) => {
    const { client } = scope;
    const review = await lockReview(client, input.reviewId);
    if (!review || review.project_id !== input.projectId || !review.session_id) return { kind: 'not_found' };
    if (Number(review.version) !== input.expectedVersion) return { kind: 'stale', currentVersion: Number(review.version) };
    if (review.status === 'completed') return { kind: 'conflict', conflictType: 'review_completed', factId: review.id, message: 'This review is done.' };
    if (review.status !== 'started') return { kind: 'conflict', conflictType: 'review_not_started', factId: review.id, message: 'This review was never started.' };
    const session = await client.query<{ status: string }>('SELECT status FROM learning_sessions WHERE id = $1', [review.session_id]);
    if (session.rows[0]?.status !== 'active') return { kind: 'conflict', conflictType: 'session_not_active', factId: review.session_id, message: 'Reopen the review before moving on.' };
    // The exercise of the current position: the one of its planned target and revision in this session, whatever instant it was shown at.
    const position = review.items[Number(review.position) - 1];
    const current = position ? await client.query<{ id: string; evaluation_status: string; difficulty_status: string | null }>(
      `SELECT id, evaluation_status, difficulty_status FROM exercise_administrations
       WHERE session_id = $1 AND target_id = $2 AND target_revision = $3 ORDER BY shown_at DESC, id DESC LIMIT 1`,
      [review.session_id, position.targetId, position.targetRevision],
    ) : null;
    const open = current?.rows[0];
    if (open?.evaluation_status === 'awaiting_answer') return { kind: 'conflict', conflictType: 'exercise_answer_required', factId: open.id, message: 'Answer the current review exercise, or choose “Non lo so”, first.' };
    if (open?.difficulty_status === 'pending') return { kind: 'conflict', conflictType: 'exercise_difficulty_required', factId: open.id, message: 'Close the difficulty question of the current exercise first.' };
    const advanced = await advanceReview(scope, review, review.session_id, Number(review.position));
    const event = await appendReviewEvent(scope, review.id, advanced.completed ? 'review_completed' : 'review_advanced', advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {});
    const receipt = completedReceipt(scope, { reviewId: review.id, ...(advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {}) }, event.seq);
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

/** ONECHAT (D16): a review ended since the Tutor of a study chat last wrote, as its next turn reads it (`ripasso`). */
export interface ReviewReport {
  readonly data: string;
  readonly obiettivi: readonly { readonly targetId: string; readonly enunciato: string | null; readonly livello: number; readonly esito: string }[];
}

/**
 * ONECHAT (D16): the report of the latest review completed (its `review_completed` fact) after the last message the Tutor delivered in this study chat: the
 * review's day and, in the order they were answered, the targets asked with statement, level and outcome. A chat where the Tutor has not
 * written yet gets none: it has nothing to catch up on.
 */
export async function readReviewReport(client: Queryable, input: { projectId: string; sessionId: string }): Promise<ReviewReport | null> {
  const rows = await client.query<{ plan_day: string; target_id: string; statement: string | null; level: number; outcome: string; dont_know: boolean }>(
    `WITH last AS (
       SELECT max(seq) AS seq FROM tutor_study_entries WHERE session_id = $2 AND author = 'tutor' AND delivery_status = 'delivered' AND NOT interrupted
     ), latest AS (
       SELECT r.session_id, r.plan_day FROM reviews r JOIN project_events done ON done.project_id = r.project_id AND done.event_type = 'review_completed'
         AND done.refs->>'reviewId' = r.id::text, last
       WHERE r.project_id = $1 AND r.session_id IS NOT NULL AND last.seq IS NOT NULL AND done.seq > last.seq
       ORDER BY done.seq DESC LIMIT 1
     )
     SELECT latest.plan_day::text, a.target_id::text, target->>'statement' AS statement, (a.item->>'level')::int AS level, x.outcome::text,
            (a.answer->>'kind' = 'dont_know') AS dont_know
     FROM latest JOIN exercise_administrations a ON a.session_id = latest.session_id AND a.evaluation_status = 'evaluated'
     JOIN exercise_evidences x ON x.exercise_id = a.id
     JOIN project_events ev ON ev.event_id = a.answer_event_id
     LEFT JOIN project_roadmaps rm ON rm.project_id = $1 AND rm.status = 'approved'
     LEFT JOIN LATERAL (SELECT t AS target FROM jsonb_array_elements(rm.proposal->'targets') t WHERE t->>'id' = a.target_id::text LIMIT 1) found ON true
     ORDER BY ev.seq`, [input.projectId, input.sessionId]);
  if (!rows.rows.length) return null;
  return { data: rows.rows[0]!.plan_day, obiettivi: rows.rows.map((row) => ({ targetId: row.target_id, enunciato: row.statement, livello: Number(row.level),
    esito: row.dont_know ? HISTORY_TOOL_TEXTS.dontKnow : OUTCOME_LABELS[row.outcome] ?? row.outcome })) };
}

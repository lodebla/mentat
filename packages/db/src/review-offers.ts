import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { selectContinuationReview, selectQuickReview, QUICK_REVIEW_SECONDS, type ReviewPlanItem, type ReviewSelection } from '@mentat/engine';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { answerDontKnowForSwitch, lockActiveSessionForSwitch, readProjectSessionFocus, suspendLearningSession } from './learning-sessions';
import { accountPlanDay, ensureReviewPlanInTransaction, publishReviewPlanFacts, readDayReviewBudgetSeconds, readReviewQueue, reviewSessionSummary, type ReviewPlanSettings, type StoredReviewItem } from './review-plan';
import { appendReviewEvent, appendReviewSessionFact, beginReview, completeStart, lockReview, reopenReview, reviewColumns, type ReviewRow } from './review-sessions';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

/** The fields the receipt of an offer carries beyond the common ones: what the session holds. */
async function startedFields(client: Queryable, reviewId: string): Promise<JsonObject> {
  const summary = (await reviewSessionSummary(client, reviewId))!;
  return {
    outcome: 'started', budgetSeconds: summary.budgetSeconds, estimatedDurationSeconds: summary.estimatedDurationSeconds,
    targetIds: summary.targetIds, reviewIds: summary.reviewIds,
  };
}

/** An offer with nothing eligible: said in words, with no exercise, no result and no event; the same commandId answers the same. */
async function noEligibleReview(scope: CommandScope, message: string): Promise<CommandOutcome> {
  const last = await scope.client.query<{ seq: number }>('SELECT COALESCE(max(seq), 0) AS seq FROM project_events WHERE project_id = $1', [scope.projectId]);
  const seq = Number(last.rows[0]!.seq);
  const receipt = { status: 'completed', commandId: scope.commandId, projectId: scope.projectId, seq, completedAt: scope.now.toISOString(), outcome: 'no_eligible_review', message };
  await storeCommand(scope, receipt, seq, null);
  return { kind: 'completed', receipt, queueWorkId: null };
}

const storedItem = (item: ReviewPlanItem): StoredReviewItem => ({
  targetId: item.targetId, targetRevision: item.targetRevision, conceptId: item.conceptId, level: item.level, recallOnly: item.recallOnly,
  reason: item.reason, estimatedDurationSeconds: item.estimatedDurationSeconds,
});

interface SessionOffer {
  readonly mode: 'quick' | 'voluntary';
  readonly selection: ReviewSelection;
  readonly budgetSeconds: number;
  readonly parent: ReviewRow | null;
  readonly dontKnowExerciseId: string | undefined;
  readonly settings: ReviewPlanSettings;
  readonly unavailable: string;
}

/**
 * Opens the session of an offer: the atomic switch from the active session (its open exercise is left only through the explicit «Non
 * lo so»), a review of the chosen kind and its first exercise. It takes no part of the day's budget: no reservation is made. A day not
 * planned yet is planned here, only for a session that starts: the offer holds its project's row and then takes the learner's plan
 * lock, and no plan transaction ever waits for a project row. When no exercise can be administered the whole attempt, plan included, is
 * undone and the learner is told so.
 */
async function openOfferedSession(scope: CommandScope, offer: SessionOffer): Promise<CommandOutcome> {
  const { client } = scope;
  await client.query('SAVEPOINT review_offer');
  const locked = await lockActiveSessionForSwitch(client, scope.projectId, offer.dontKnowExerciseId);
  if ('conflict' in locked) return locked.conflict;
  let dontKnowWorkId: string | null = null;
  if (locked.openExerciseId) {
    const answered = await answerDontKnowForSwitch(client, { openExerciseId: locked.openExerciseId, projectId: scope.projectId, accountId: scope.accountId, commandId: scope.commandId, now: scope.now });
    if ('conflict' in answered) return answered.conflict;
    dontKnowWorkId = answered.workId;
  }
  const previous = locked.previous;
  if (previous) await suspendLearningSession(client, previous.id, scope.projectId, scope.now);
  const project = await client.query<{ activation_version: number }>('SELECT activation_version FROM projects WHERE id = $1', [scope.projectId]);
  const activationVersion = Number(project.rows[0]!.activation_version) + 1;
  const sessionId = randomUUID();
  const first = offer.selection.items[0]!;
  await client.query(
    `INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, kind, activation_version, started_at, activated_at)
     VALUES ($1, $2, $3, $4, 'active', 'review', $5, $6, $6)`,
    [sessionId, scope.accountId, scope.projectId, first.conceptId, activationVersion, scope.now],
  );
  await client.query('UPDATE projects SET activation_version = $2 WHERE id = $1', [scope.projectId, activationVersion]);
  const { planDay } = await accountPlanDay(client, scope.accountId, scope.now);
  // The session belongs to the day's plan; a day not planned yet is planned now, for a session that starts.
  const todayPlan = 'SELECT id FROM review_plans WHERE account_id = $1 AND plan_day = $2::date ORDER BY version DESC LIMIT 1';
  let planId = (await client.query<{ id: string }>(todayPlan, [scope.accountId, planDay])).rows[0]?.id;
  if (!planId) {
    await ensureReviewPlanInTransaction(client, { accountId: scope.accountId, now: scope.now, settings: offer.settings });
    planId = (await client.query<{ id: string }>(todayPlan, [scope.accountId, planDay])).rows[0]!.id;
  }
  const reviewId = randomUUID();
  await client.query(
    `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds, session_id, interrupted_session_id,
                          started_at, mode, budget_seconds, budget_exceeded, parent_review_id)
     VALUES ($1, $2, $3, $4, $5::date, 0, 'started', $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [reviewId, scope.accountId, scope.projectId, planId, planDay, JSON.stringify(offer.selection.items.map(storedItem)), offer.selection.estimatedSeconds, sessionId,
      previous?.kind === 'study' ? previous.id : null, scope.now, offer.mode, offer.budgetSeconds, offer.mode === 'voluntary', offer.parent?.id ?? null],
  );
  await appendProjectEvent(client, {
    projectId: scope.projectId, sessionId, type: 'session_switched', now: scope.now, causedBy: scope.commandId,
    refs: { projectId: scope.projectId, sessionId, ...(previous ? { previousSessionId: previous.id } : {}) }, data: await readProjectSessionFocus(client, scope.projectId),
  });
  // A first trial that deserves «Spiegami di nuovo questo» is served, then held back behind the offer: the session starts all the same.
  const advanced = await beginReview(scope, (await lockReview(client, reviewId))!, sessionId);
  if (!advanced.exerciseId && !advanced.offered) {
    await client.query('ROLLBACK TO SAVEPOINT review_offer');
    return noEligibleReview(scope, offer.unavailable);
  }
  const trial: Record<string, string> = advanced.exerciseId ? { exerciseId: advanced.exerciseId } : {};
  const started = await appendReviewEvent(scope, reviewId, 'review_started', trial);
  await appendReviewSessionFact(scope, reviewId, offer.mode === 'quick' ? 'review_session_started' : 'review_continuation_started', trial);
  return completeStart(scope, { reviewId, sessionId, ...trial, ...(previous ? { previousSessionId: previous.id } : {}) }, started.seq, dontKnowWorkId, await startedFields(client, reviewId));
}

/**
 * An offer runs once per commandId: a replay answers from its receipt before anything else is read or written. Only a session that
 * started may have brought the plan up to date: its facts are published after the commit, under each project's lock.
 */
async function runOffer(
  pool: Pool,
  input: { readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly now: Date },
  commandType: string,
  payload: JsonObject,
  body: (scope: CommandScope) => Promise<CommandOutcome>,
): Promise<CommandOutcome> {
  let ran = false;
  // A session that starts before the day is planned plans it in this transaction: the account's projects are locked first, in ID order.
  const outcome = await runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType, payload, now: input.now }, (scope) => {
    ran = true;
    return body(scope);
  }, { lockAccountProjects: true });
  if (ran && outcome.kind === 'completed' && outcome.receipt.outcome === 'started') await publishReviewPlanFacts(pool, input.accountId, input.now);
  return outcome;
}

/**
 * «Sessione lampo»: one or two reviews from the head of the queue of the first project only, within two minutes. Asked for another
 * project, or when nothing fits, it says why and creates nothing. A quick session already open today is reopened, never duplicated.
 */
export async function startQuickReview(
  pool: Pool,
  input: { readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly dontKnowExerciseId?: string; readonly now: Date; readonly settings: ReviewPlanSettings },
): Promise<CommandOutcome> {
  const payload = input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {};
  return runOffer(pool, input, 'start_quick_review', payload, async (scope) => {
    const { client } = scope;
    const { planDay } = await accountPlanDay(client, input.accountId, input.now);
    const open = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews WHERE project_id = $1 AND plan_day = $2::date AND mode = 'quick' AND status = 'started' AND session_id IS NOT NULL
       ORDER BY started_at DESC, id DESC LIMIT 1 FOR UPDATE`, [input.projectId, planDay],
    )).rows[0];
    if (open) return reopenReview(scope, open, open.session_id!, input.dontKnowExerciseId, await startedFields(client, open.id));
    // V07: on the day of a return the quick session starts where the return's plan does, one recall per concept.
    const { items: queue } = await readReviewQueue(client, input.accountId, input.now, 'any', true);
    const picked = selectQuickReview(queue);
    if (!queue.some((item) => item.projectId === input.projectId)) return noEligibleReview(scope, 'Per questo progetto non c’è nessun ripasso da fare ora: nessuna prova è stata creata.');
    if (!picked) return noEligibleReview(scope, 'Il primo ripasso in coda richiede più di due minuti: la sessione lampo non parte e nessuna prova è stata creata.');
    if (picked.projectId !== input.projectId) return noEligibleReview(scope, 'La sessione lampo parte dal progetto in cima al piano: per questo progetto non parte nulla e nessuna prova è stata creata.');
    return openOfferedSession(scope, {
      mode: 'quick', selection: picked, budgetSeconds: QUICK_REVIEW_SECONDS, parent: null, dontKnowExerciseId: input.dontKnowExerciseId, settings: input.settings,
      unavailable: 'Nessun ripasso idoneo entra nei due minuti: nessuna prova è stata creata.',
    });
  });
}

/**
 * «Ripassa ancora»: after a review session is completed the learner may choose more of the project. Only the explicit command starts
 * it, it says it passes the day's budget, and a continuation of the same session is never made twice.
 */
export async function continueReview(
  pool: Pool,
  input: { readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly reviewSessionId: string; readonly dontKnowExerciseId?: string; readonly now: Date; readonly settings: ReviewPlanSettings },
): Promise<CommandOutcome> {
  const payload = { reviewSessionId: input.reviewSessionId, ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}) };
  return runOffer(pool, input, 'continue_review', payload, async (scope) => {
    const { client } = scope;
    const parent = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews WHERE project_id = $1 AND session_id = $2 AND status IN ('started', 'completed') FOR UPDATE`, [input.projectId, input.reviewSessionId],
    )).rows[0];
    if (!parent) return { kind: 'not_found' };
    if (parent.status !== 'completed') return { kind: 'conflict', conflictType: 'review_not_completed', factId: parent.id, message: 'Finish this review before choosing to review more.' };
    const child = (await client.query<ReviewRow>(`SELECT ${reviewColumns} FROM reviews WHERE parent_review_id = $1 AND mode = 'voluntary' FOR UPDATE`, [parent.id])).rows[0];
    if (child?.status === 'started') return reopenReview(scope, child, child.session_id!, input.dontKnowExerciseId, await startedFields(client, child.id));
    if (child) return { kind: 'conflict', conflictType: 'continuation_completed', factId: child.id, message: 'This continuation was already done: continue from it to review more.' };
    const { planDay } = await accountPlanDay(client, input.accountId, input.now);
    const done = await client.query<{ target_id: string }>(
      `SELECT DISTINCT a.target_id FROM exercise_administrations a JOIN reviews r ON r.session_id = a.session_id
       WHERE r.project_id = $1 AND r.plan_day = $2::date`, [input.projectId, planDay],
    );
    // The size of the day's budget, read as the plan reads it, without writing a plan for a choice that may not start.
    const { budgetSeconds } = await readDayReviewBudgetSeconds(client, input.accountId, planDay, input.settings);
    const { items: queue } = await readReviewQueue(client, input.accountId, input.now);
    const picked = selectContinuationReview(queue, input.projectId, budgetSeconds, done.rows.map((row) => row.target_id));
    if (!picked) return noEligibleReview(scope, 'Per questo progetto non c’è altro da ripassare ora: nessuna prova è stata creata.');
    return openOfferedSession(scope, {
      mode: 'voluntary', selection: picked, budgetSeconds, parent, dontKnowExerciseId: input.dontKnowExerciseId, settings: input.settings,
      unavailable: 'Nessun ripasso idoneo è pronto ora: nessuna prova è stata creata.',
    });
  });
}

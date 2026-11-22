import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { composeReviewPlan, reviewPlanDay, selectContinuationReview, selectQuickReview, QUICK_REVIEW_SECONDS, type ReviewPlanItem, type ReviewSelection } from '@mentat/engine';
import { appendProjectEvent, runCommand, storeCommand, type CommandOutcome, type CommandScope } from './assessment';
import { answerDontKnowForSwitch, lockActiveSessionForSwitch, readProjectSessionFocus, suspendLearningSession } from './learning-sessions';
import { ensureReviewPlan, isArchivedProject, projectCandidates, reviewSessionSummary, type ReviewPlanSettings, type StoredReviewItem } from './review-plan';
import { advanceReview, appendReviewEvent, appendReviewSessionFact, completeStart, lockReview, reopenReview, reviewColumns, type ReviewRow } from './review-sessions';

type Queryable = Pool | PoolClient;
type JsonObject = Record<string, unknown>;

/** Enough for a queue nobody budgets: the learner's whole real need, in Fondamenta's order. */
const UNBOUNDED_SECONDS = 1_000_000_000;

/**
 * The learner's whole queue of reviews, every project, in the order of the plan: the quick session and a voluntary continuation read it
 * beyond the budget. A target a review started today still holds ahead of its position stays out, so it is never offered twice.
 */
async function readReviewQueue(client: Queryable, accountId: string, now: Date): Promise<ReviewPlanItem[]> {
  const { planDay } = reviewPlanDay(now, null);
  const held = new Set<string>();
  const started = await client.query<{ project_id: string; items: StoredReviewItem[]; position: number }>(
    "SELECT project_id, items, position FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND mode = 'ordinary' AND status = 'started'", [accountId, planDay],
  );
  for (const review of started.rows) for (const item of review.items.slice(Number(review.position))) held.add(`${review.project_id}\u0000${item.targetId}`);
  const projects = await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id', [accountId]);
  const candidates = [];
  for (const { id } of projects.rows) {
    if (await isArchivedProject(client, id)) continue;
    candidates.push(...(await projectCandidates(client, id, now)).filter((candidate) => !held.has(`${id}\u0000${candidate.targetId}`)));
  }
  return composeReviewPlan({ now, timeZone: null, budgetSeconds: UNBOUNDED_SECONDS, reservedSeconds: 0, candidates }).items.slice();
}

async function currentPlan(client: Queryable, accountId: string): Promise<{ id: string; budgetSeconds: number }> {
  const row = (await client.query<{ id: string; budget_seconds: number }>('SELECT id, budget_seconds FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [accountId])).rows[0];
  if (!row) throw new Error('The review plan must exist before a session is offered.');
  return { id: row.id, budgetSeconds: Number(row.budget_seconds) };
}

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
  readonly unavailable: string;
}

/**
 * Opens the session of an offer: the atomic switch from the active session (its open exercise is left only through the explicit «Non
 * lo so»), a review of the chosen kind and its first exercise. It takes no part of the day's budget: no reservation is made. When no
 * exercise can be administered the whole attempt is undone and the learner is told so.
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
  const { planDay } = reviewPlanDay(scope.now, null);
  const plan = await currentPlan(client, scope.accountId);
  const reviewId = randomUUID();
  await client.query(
    `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds, session_id, interrupted_session_id,
                          started_at, mode, budget_seconds, budget_exceeded, parent_review_id)
     VALUES ($1, $2, $3, $4, $5::date, 0, 'started', $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14)`,
    [reviewId, scope.accountId, scope.projectId, plan.id, planDay, JSON.stringify(offer.selection.items.map(storedItem)), offer.selection.estimatedSeconds, sessionId,
      previous?.kind === 'study' ? previous.id : null, scope.now, offer.mode, offer.budgetSeconds, offer.mode === 'voluntary', offer.parent?.id ?? null],
  );
  await appendProjectEvent(client, {
    projectId: scope.projectId, sessionId, type: 'session_switched', now: scope.now, causedBy: scope.commandId,
    refs: { projectId: scope.projectId, sessionId, ...(previous ? { previousSessionId: previous.id } : {}) }, data: await readProjectSessionFocus(client, scope.projectId),
  });
  const advanced = await advanceReview(scope, (await lockReview(client, reviewId))!, sessionId, 0);
  if (!advanced.exerciseId) {
    await client.query('ROLLBACK TO SAVEPOINT review_offer');
    return noEligibleReview(scope, offer.unavailable);
  }
  const started = await appendReviewEvent(scope, reviewId, 'review_started', { exerciseId: advanced.exerciseId });
  await appendReviewSessionFact(scope, reviewId, offer.mode === 'quick' ? 'review_session_started' : 'review_continuation_started', { exerciseId: advanced.exerciseId });
  return completeStart(scope, { reviewId, sessionId, exerciseId: advanced.exerciseId, ...(previous ? { previousSessionId: previous.id } : {}) }, started.seq, dontKnowWorkId, await startedFields(client, reviewId));
}

/**
 * «Sessione lampo»: one or two reviews from the head of the queue of the first project only, within two minutes. Asked for another
 * project, or when nothing fits, it says why and creates nothing. A quick session already open today is reopened, never duplicated.
 */
export async function startQuickReview(
  pool: Pool,
  input: { readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly dontKnowExerciseId?: string; readonly now: Date; readonly settings: ReviewPlanSettings },
): Promise<CommandOutcome> {
  await ensureReviewPlan(pool, { accountId: input.accountId, now: input.now, settings: input.settings });
  const payload = input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {};
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'start_quick_review', payload, now: input.now }, async (scope) => {
    const { client } = scope;
    const { planDay } = reviewPlanDay(input.now, null);
    const open = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews WHERE project_id = $1 AND plan_day = $2::date AND mode = 'quick' AND status = 'started' AND session_id IS NOT NULL
       ORDER BY started_at DESC, id DESC LIMIT 1 FOR UPDATE`, [input.projectId, planDay],
    )).rows[0];
    if (open) return reopenReview(scope, open, open.session_id!, input.dontKnowExerciseId, await startedFields(client, open.id));
    const queue = await readReviewQueue(client, input.accountId, input.now);
    const picked = selectQuickReview(queue);
    if (!queue.some((item) => item.projectId === input.projectId)) return noEligibleReview(scope, 'Per questo progetto non c’è nessuna review da fare ora: nessuna prova è stata creata.');
    if (!picked) return noEligibleReview(scope, 'La prima review in coda richiede più di due minuti: la sessione lampo non parte e nessuna prova è stata creata.');
    if (picked.projectId !== input.projectId) return noEligibleReview(scope, 'La sessione lampo parte dal progetto in cima al piano: per questo progetto non parte nulla e nessuna prova è stata creata.');
    return openOfferedSession(scope, {
      mode: 'quick', selection: picked, budgetSeconds: QUICK_REVIEW_SECONDS, parent: null, dontKnowExerciseId: input.dontKnowExerciseId,
      unavailable: 'Nessuna review idonea entra nei due minuti: nessuna prova è stata creata.',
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
  await ensureReviewPlan(pool, { accountId: input.accountId, now: input.now, settings: input.settings });
  const payload = { reviewSessionId: input.reviewSessionId, ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}) };
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'continue_review', payload, now: input.now }, async (scope) => {
    const { client } = scope;
    const parent = (await client.query<ReviewRow>(
      `SELECT ${reviewColumns} FROM reviews WHERE project_id = $1 AND session_id = $2 AND status IN ('started', 'completed') FOR UPDATE`, [input.projectId, input.reviewSessionId],
    )).rows[0];
    if (!parent) return { kind: 'not_found' };
    if (parent.status !== 'completed') return { kind: 'conflict', conflictType: 'review_not_completed', factId: parent.id, message: 'Finish this review before choosing to review more.' };
    const child = (await client.query<ReviewRow>(`SELECT ${reviewColumns} FROM reviews WHERE parent_review_id = $1 AND mode = 'voluntary' FOR UPDATE`, [parent.id])).rows[0];
    if (child?.status === 'started') return reopenReview(scope, child, child.session_id!, input.dontKnowExerciseId, await startedFields(client, child.id));
    if (child) return { kind: 'conflict', conflictType: 'continuation_completed', factId: child.id, message: 'This continuation was already done: continue from it to review more.' };
    const { planDay } = reviewPlanDay(input.now, null);
    const done = await client.query<{ target_id: string }>(
      `SELECT DISTINCT a.target_id FROM exercise_administrations a JOIN reviews r ON r.session_id = a.session_id
       WHERE r.project_id = $1 AND r.plan_day = $2::date`, [input.projectId, planDay],
    );
    const plan = await currentPlan(client, input.accountId);
    const picked = selectContinuationReview(await readReviewQueue(client, input.accountId, input.now), input.projectId, plan.budgetSeconds, done.rows.map((row) => row.target_id));
    if (!picked) return noEligibleReview(scope, 'Per questo progetto non c’è altro da ripassare ora: nessuna prova è stata creata.');
    return openOfferedSession(scope, {
      mode: 'voluntary', selection: picked, budgetSeconds: plan.budgetSeconds, parent, dontKnowExerciseId: input.dontKnowExerciseId,
      unavailable: 'Nessuna review idonea è pronta ora: nessuna prova è stata creata.',
    });
  });
}

import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { classifyPause, composeReviewPlan, conceptPrerequisites, distributeReentryReviews, planDayAfter, reentryDistributionOnDay, reviewPlanDay, type DistributedReview, type ExerciseItem, type ReconstructedMemoryState, type ReentryDistribution, type ReentryDistributionOnDay, type ReentrySampleOutcome, type ReviewNeedFact, type ReviewPlanCandidate, type ReviewPlanItem, type ReviewReason, type ReviewReentryOrder } from '@mentat/engine';
import { readAccountTimeZone } from './account-time-zone';
import { abandonedTrial } from './abandoned-trial';
import { appendProjectEvent, canonicalJson } from './assessment';
import { isTargetUnderReview, requestExercisePreparation } from './exercise-preparations';
import { calculateProjectLearning } from './learning-progress';
import { isProjectArchived } from './object-lifecycle';
import { readLastExercise } from './exercise-administration';
import { reviewExplainAgain } from './review-explain-again';
import { readLastStudyActivity } from './study-activity';

type Queryable = Pool | PoolClient;

/** One planned item as a review keeps it: what the code administers, at which level, and the estimate the budget counted. */
export interface StoredReviewItem {
  readonly targetId: string;
  readonly targetRevision: string;
  readonly conceptId: string;
  readonly level: 1 | 2 | 3;
  readonly recallOnly: boolean;
  readonly reason: ReviewReason;
  readonly estimatedDurationSeconds: number;
}

/** A command of the learner outside any project: its receipt, a refusal of its own (`F`), a reused id or a blocked account. */
export type LearnerCommandResult<R, F = never> =
  | { readonly kind: 'completed'; readonly receipt: R }
  | { readonly kind: 'command_id_reused' }
  | { readonly kind: 'account_blocked'; readonly error: 'account_deactivated' | 'password_change_required' }
  | F;

export type LearnerCommandOutcome = LearnerCommandResult<{ status: 'completed'; commandId: string; planVersion: number; completedAt: string }>;

export interface ReviewPlanSettings {
  /** The instance's «Durata preferita delle review» before the learner chooses one. */
  readonly defaultBudgetSeconds: number;
  /** The instance's significant pause (`significantPauseHours` of the limits); 48 hours when absent. */
  readonly significantPauseHours?: number;
  /** V09: the days after a return's outcome its residual reviews are spread over (`reentryHorizonDays` of the limits); 7 when absent. */
  readonly reentryHorizonDays?: number;
}

/** The learner's day budget: the chosen duration, or the instance default. */
export async function readReviewBudgetSeconds(client: Queryable, accountId: string, settings: ReviewPlanSettings): Promise<number> {
  const preference = await client.query<{ duration_minutes: number }>('SELECT duration_minutes FROM learner_review_preferences WHERE account_id = $1', [accountId]);
  return preference.rows[0] ? Number(preference.rows[0].duration_minutes) * 60 : settings.defaultBudgetSeconds;
}

/** Days between a pass reached by completing a partial answer and the review of the whole goal. */
const COMPLETE_REVIEW_DAYS = 3;

/**
 * The project's targets that may need a review now, as Fondamenta's queue reads them. Archived targets are no longer among the roadmap's
 * targets; a target engaged in an open administration or an evaluation is marked so and stays out of the queue.
 */
export async function projectCandidates(client: Queryable, projectId: string, now: Date): Promise<ReviewPlanCandidate[]> {
  const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string; conceptId: string; requiredLevel: 1 | 2 | 3 }[] } }>(
    "SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId],
  );
  const targets = roadmap.rows[0]?.proposal.targets ?? [];
  if (targets.length === 0) return [];
  const learning = await calculateProjectLearning(client, projectId, now);
  const confusions = (await client.query<{ concept_id: string; confused_with: string | null }>(
    `SELECT DISTINCT ON (concept_id) concept_id,confused_with FROM study_check_ins
      WHERE project_id=$1 AND updated_at BETWEEN $2::timestamptz-interval '30 days' AND $2 ORDER BY concept_id,updated_at DESC,session_id`, [projectId,now])).rows;
  const neighbors = new Map(confusions.map((entry) => [entry.concept_id,entry.confused_with]));
  const memories = await client.query<{ target_id: string; target_revision: string; memory: ReconstructedMemoryState }>(
    'SELECT target_id, target_revision, memory FROM target_memory_states WHERE project_id = $1', [projectId],
  );
  // V09: a return's sample whose evaluation broke stays recoverable on its administration (retry): while it is the target's latest
  // administration, the target is not assigned again on the return's day nor on the next one; after it, it is due like any target.
  // Any other broken evaluation leaves its target to the queue, as before.
  const engaged = await client.query<{ target_id: string; shown: boolean; evaluating: boolean }>(
    `SELECT a.target_id, bool_or(a.evaluation_status = 'awaiting_answer') AS shown,
            bool_or(a.evaluation_status <> 'awaiting_answer') AS evaluating
     FROM exercise_administrations a
     WHERE a.project_id = $1 AND NOT ${abandonedTrial('a')} AND (a.evaluation_status IN ('awaiting_answer', 'pending')
       OR EXISTS (SELECT 1 FROM exercise_evaluation_runs r WHERE r.exercise_id = a.id AND r.status = 'active')
       OR (a.evaluation_status = 'error'
         AND NOT EXISTS (SELECT 1 FROM exercise_administrations later
           WHERE later.project_id = a.project_id AND later.target_id = a.target_id AND later.content_seq > a.content_seq)
         AND EXISTS (SELECT 1 FROM reviews rv
           JOIN review_reentries re ON re.account_id = rv.account_id AND re.plan_day = rv.plan_day
           JOIN review_plans rp ON rp.id = re.plan_id
           WHERE rv.session_id = a.session_id AND rv.project_id = a.project_id AND rv.mode = 'ordinary'
             AND ($2::timestamptz AT TIME ZONE rp.time_zone)::date <= rv.plan_day + 1)))
     GROUP BY a.target_id`, [projectId, now.toISOString()],
  );
  // The ready items: admitted, never retired, ordinary (a pretest probe is served by the pretest only). A review never waits for a
  // preparation, so only these can be planned.
  const ready = await client.query<{ final_item: ExerciseItem }>(
    `SELECT p.final_item FROM assessment_pool p
     WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item IS NOT NULL AND p.purpose = 'study'
       AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)`, [projectId],
  );
  // Exercises never administers the project's last exercise again right away: the plan cannot count on its item.
  const lastItemId = (await readLastExercise(client, projectId))?.itemId;
  // V07: where no item can come for a target without a ready one (E18 review hold, last preparation in hold or failed).
  const held = new Set((await client.query<{ key: string }>(
    "SELECT target_id || E'\\x01' || target_revision || E'\\x01' || level AS key FROM target_reviews WHERE project_id = $1", [projectId],
  )).rows.map(({ key }) => key));
  const stopped = new Set((await client.query<{ key: string }>(
    `SELECT key FROM (
       SELECT DISTINCT ON (p.target_id, p.target_revision, p.level) p.target_id || E'\\x01' || p.target_revision || E'\\x01' || p.level AS key, p.status
       FROM exercise_preparations p JOIN work_items w ON w.id = p.work_id WHERE p.project_id = $1 AND p.purpose = 'study'
       ORDER BY p.target_id, p.target_revision, p.level, (p.status = 'pending') DESC, w.accepted_seq DESC, w.accepted_at DESC) last
     WHERE status IN ('hold', 'failed')`, [projectId],
  )).rows.map(({ key }) => key));
  // A target passed by completing a partial answer, right after reading the solution, owes one review of the whole goal. Any later pass pays it.
  const completed = new Map((await client.query<{ key: string; answered_at: Date }>(
    `SELECT key, answered_at FROM (
       SELECT DISTINCT ON (e.target_id, e.target_revision) e.target_id || E'\\x01' || e.target_revision AS key, e.answered_at, a.completes
       FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id
       WHERE e.project_id = $1 AND e.outcome = 'pass' AND NOT e.after_clarification AND a.answer->>'kind' = 'answer'
         AND NOT EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id = e.id)
         AND NOT EXISTS (SELECT 1 FROM assessment_runs r WHERE r.id = a.assessment_run_id AND r.kind = 'pretest')
       ORDER BY e.target_id, e.target_revision, e.answered_at DESC, e.id) last
     WHERE completes IS NOT NULL`, [projectId],
  )).rows.map((row) => [row.key, row.answered_at]));
  return targets.map((target): ReviewPlanCandidate => {
    const memory = memories.rows.find((row) => row.target_id === target.id && row.target_revision === target.revision)?.memory;
    const scheduled = memory?.status === 'scheduled' ? memory : null;
    const progress = learning?.projections.targets.find((entry) => entry.targetId === target.id);
    const needsVerification = progress?.needsVerification ?? false;
    const completedAt = progress?.progress === 'learned' ? completed.get(`${target.id}\u0001${target.revision}`) : undefined;
    const completeReviewAt = completedAt && new Date(completedAt.getTime() + COMPLETE_REVIEW_DAYS * 86_400_000).toISOString();
    const completeReviewDue = completeReviewAt !== undefined && Date.parse(completeReviewAt) <= now.getTime();
    const due = scheduled !== null && Date.parse(scheduled.dueAt) <= now.getTime();
    const level = needsVerification || completeReviewDue ? target.requiredLevel : 2;
    const recallOnly = due && level === 2;
    const durations = ready.rows.map(({ final_item }) => final_item)
      .filter((item) => item.knowledgeTarget === target.id && String(item.targetRevision) === target.revision && item.level === level
        && item.status === 'validated' && (!recallOnly || item.memoryMeasurement === 'recall') && item.itemId !== lastItemId)
      .map((item) => item.estimatedDurationSeconds);
    const key = `${target.id}\u0001${target.revision}\u0001${level}`;
    const engagement = engaged.rows.find((row) => row.target_id === target.id);
    return {
      projectId,
      targetId: target.id,
      targetRevision: target.revision,
      conceptId: target.conceptId,
      contrastWith: neighbors.get(target.conceptId) ?? null,
      level,
      recallOnly,
      estimatedDurationSeconds: durations.length > 0 ? Math.max(...durations) : null,
      itemObtainable: !held.has(key) && !stopped.has(key),
      dueAt: completeReviewAt && (!scheduled || Date.parse(completeReviewAt) < Date.parse(scheduled.dueAt)) ? completeReviewAt : scheduled?.dueAt ?? null,
      lastRecallAt: scheduled?.lastMemoryReviewAt ?? completedAt?.toISOString() ?? null,
      needsVerification,
      archived: false,
      hasActiveExercise: engagement?.shown === true,
      isBeingEvaluated: engagement?.evaluating === true,
    };
  });
}

/**
 * The targets a review session started that day still holds: every planned item after its current position. Keys are
 * `projectId\0targetId`. The ordinary plan and the other modes leave them to that session, whatever its mode; `ordinary` reads only the
 * holds of the ordinary review.
 */
async function heldReviewTargets(client: Queryable, accountId: string, planDay: string, heldBy: 'any' | 'ordinary' = 'any'): Promise<Set<string>> {
  const started = await client.query<{ project_id: string; items: StoredReviewItem[]; position: number }>(
    `SELECT project_id, items, position FROM reviews
     WHERE account_id = $1 AND plan_day = $2::date AND status = 'started' AND session_id IS NOT NULL AND ($3::text = 'any' OR mode = 'ordinary')`,
    [accountId, planDay, heldBy],
  );
  const held = new Set<string>();
  for (const review of started.rows) for (const item of review.items.slice(Number(review.position))) held.add(`${review.project_id}\u0000${item.targetId}`);
  return held;
}

/**
 * The unbudgeted queue shared by the learner's lampo choice and the offer commands, with the real need behind it: the targets that need
 * a review now, servable or not. A target a review session of the day still holds is left to it; with `heldBy: 'ordinary'` only the
 * ordinary review's holds are, so a review a quick session or a continuation left halfway still counts as one to do (the reminder).
 * With `dayOrder` the queue keeps the order of the day's plan: on the day of a return (V07) it is sampled and ordered as the return's,
 * so the quick session starts where the plan does; on the days of a return's distribution (V09) the priority concepts come first. The
 * distribution moves the plan only: what it places on later days, or beyond the horizon, stays in this queue.
 */
export async function readReviewQueue(client: Queryable, accountId: string, now: Date, heldBy: 'any' | 'ordinary' = 'any', dayOrder = false): Promise<{ items: readonly ReviewPlanItem[]; need: readonly ReviewNeedFact[]; firstLiveProjectId: string | null }> {
  const { planDay, timeZone } = await accountPlanDay(client, accountId, now);
  const held = await heldReviewTargets(client, accountId, planDay, heldBy);
  const distribution = dayOrder ? await dayDistribution(client, accountId, planDay) : null;
  const projects = await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id', [accountId]);
  const candidates: ReviewPlanCandidate[] = [];
  let firstLiveProjectId: string | null = null;
  for (const { id } of projects.rows) {
    if (await isProjectArchived(client, id)) continue;
    firstLiveProjectId ??= id;
    for (const candidate of await projectCandidates(client, id, now)) {
      if (!held.has(`${id}\u0000${candidate.targetId}`)) candidates.push(candidate);
    }
  }
  const reentry = dayOrder ? await recordedDayReentry(client, accountId, planDay) : null;
  const { items, need } = composeReviewPlan({
    now, timeZone, budgetSeconds: Number.MAX_SAFE_INTEGER, reservedSeconds: 0, candidates, ...(reentry ? { reentry: reentry.order } : {}),
    ...(distribution ? { priorityConcepts: distribution.onDay.priorityConcepts } : {}),
  });
  return { items, need, firstLiveProjectId };
}

/**
 * TUTORCTX (D14): the targets of one project that need a review now, in the queue's order, as `readReviewQueue` composes them for the
 * account: servable or not, those a review session of the day still holds left to it. The Tutor of a resumed study chat reads them.
 */
export async function readProjectReviewNeed(client: Queryable, accountId: string, projectId: string, now: Date): Promise<readonly ReviewNeedFact[]> {
  const { planDay, timeZone } = await accountPlanDay(client, accountId, now);
  const held = await heldReviewTargets(client, accountId, planDay);
  const candidates = (await projectCandidates(client, projectId, now)).filter((candidate) => !held.has(`${projectId}\u0000${candidate.targetId}`));
  return composeReviewPlan({ now, timeZone, budgetSeconds: Number.MAX_SAFE_INTEGER, reservedSeconds: 0, candidates }).need;
}

/** The day's budget: the learner's duration, never below what the reviews already started that day reserved. */
export async function readDayReviewBudgetSeconds(client: Queryable, accountId: string, planDay: string, settings: ReviewPlanSettings): Promise<{ budgetSeconds: number; reservedSeconds: number }> {
  const reserved = await client.query<{ reserved_seconds: number }>(
    'SELECT reserved_seconds FROM learner_review_budgets WHERE account_id = $1 AND budget_day = $2::date', [accountId, planDay],
  );
  const reservedSeconds = Number(reserved.rows[0]?.reserved_seconds ?? 0);
  return { budgetSeconds: Math.max(await readReviewBudgetSeconds(client, accountId, settings), reservedSeconds), reservedSeconds };
}

interface PlanRow { id: string; version: number; plan_day: string; time_zone: string; budget_seconds: number }

async function currentPlanRow(client: Queryable, accountId: string): Promise<PlanRow | null> {
  const plan = await client.query<PlanRow>(
    'SELECT id, version, plan_day::text AS plan_day, time_zone, budget_seconds FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [accountId],
  );
  return plan.rows[0] ?? null;
}

export async function readCurrentReviewPlanVersion(client: Queryable, accountId: string): Promise<number | null> {
  return (await currentPlanRow(client, accountId))?.version ?? null;
}

/** The learner's published plan: its version, and its day, the one a start acts on. */
export async function readCurrentReviewPlan(client: Queryable, accountId: string): Promise<{ version: number; planDay: string } | null> {
  const current = await currentPlanRow(client, accountId);
  return current ? { version: Number(current.version), planDay: current.plan_day } : null;
}

/**
 * TZ: the learner's plan day of `now`, the one every reader and writer of the day's plan uses: the calendar day in the account's zone
 * (UTC without one), the latest plan's day kept across a change of zone until it is over in both zones (`reviewPlanDay`).
 */
export async function accountPlanDay(client: Queryable, accountId: string, now: Date): Promise<{ readonly planDay: string; readonly timeZone: string }> {
  const current = await currentPlanRow(client, accountId);
  return reviewPlanDay(now, await readAccountTimeZone(client, accountId), current ? { planDay: current.plan_day, timeZone: current.time_zone } : null);
}

/**
 * Brings the learner's plan up to date with the current facts, in the caller's transaction: a new version only when the day, the budget
 * or the proposals change. Lock order: the account row, the projects in ID order, the learner's plan, then the day's proposals.
 *
 * V12: a deactivated account is planned nothing, whoever asks (a Tutor turn or a job prepared before the deactivation): the shared lock
 * on its row is the check right before the effect, so a deactivation waits for a plan being computed and no plan follows it. The plans
 * already computed stay as they are; the first plan after the reactivation reads the time gone from the original due dates.
 *
 * V07: the first plan computed after a significant pause records the return (one per last effective study activity, so a refresh, a
 * retry, two tabs or a restart never record a second one) and always a version of its own, linked to it. The plans of that day are
 * composed as the return's: one recall per concept first, then other due recalls within the same budget.
 */
export async function ensureReviewPlanInTransaction(
  client: PoolClient,
  input: { readonly accountId: string; readonly now: Date; readonly settings: ReviewPlanSettings; readonly durationChanged?: boolean; readonly policyMigration?: boolean },
): Promise<number> {
  if (!(await client.query('SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE', [input.accountId])).rowCount) {
    return Number((await currentPlanRow(client, input.accountId))?.version ?? 0);
  }
  // Wait for ongoing grades before taking the plan lock they need. SHARE conflicts with their NO KEY UPDATE.
  await client.query('SELECT 1 FROM projects WHERE account_id = $1 ORDER BY id FOR SHARE', [input.accountId]);
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-plan:${input.accountId}`]);
  const { planDay, timeZone } = await accountPlanDay(client, input.accountId, input.now);
  // A request that read the clock before a later day was published (one held before this lock at midnight) changes nothing: the plan
  // never goes back a day, and an earlier day's proposals are never rewritten.
  const published = await currentPlanRow(client, input.accountId);
  if (published && published.plan_day > planDay) return Number(published.version);
  // A start claims its proposal with a row lock: waiting for it here makes the reads below see the review it started and its reservation.
  await client.query("SELECT id FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND status = 'proposed' FOR UPDATE", [input.accountId, planDay]);
  const taken = new Set((await client.query<{ project_id: string }>(
    "SELECT project_id FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND mode = 'ordinary' AND status IN ('started', 'completed')", [input.accountId, planDay],
  )).rows.map((row) => row.project_id));
  // Reviews already started that day cannot be undone: a shorter duration chosen afterwards leaves the day at what they hold.
  const { budgetSeconds, reservedSeconds } = await readDayReviewBudgetSeconds(client, input.accountId, planDay, input.settings);
  // A quick session or a continuation keeps the targets it still has ahead: the plan never offers them a second time.
  const held = await heldReviewTargets(client, input.accountId, planDay);
  const reentry = await dayReentry(client, input, planDay);
  // V09: a return's residual reviews wait for their day of the horizon; a new return starts over, with no distribution yet.
  const distribution = reentry?.isNew ? null : await dayDistribution(client, input.accountId, planDay);
  const projects = await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id', [input.accountId]);
  const candidates: ReviewPlanCandidate[] = [];
  for (const { id } of projects.rows) {
    // One review per project and day: once started, no reopening to chase a due date.
    if (taken.has(id) || await isProjectArchived(client, id)) continue;
    candidates.push(...(await projectCandidates(client, id, input.now)).filter((candidate) => {
      const key = `${id}\u0000${candidate.targetId}`;
      return !held.has(key) && !distribution?.onDay.held.has(key);
    }));
  }
  const composed = composeReviewPlan({
    now: input.now, timeZone, budgetSeconds, reservedSeconds, candidates, ...(reentry ? { reentry: reentry.order } : {}),
    ...(distribution ? { priorityConcepts: distribution.onDay.priorityConcepts } : {}),
  });
  const proposals: { projectId: string; items: StoredReviewItem[] }[] = [];
  for (const { projectId, ...item } of composed.items) {
    const stored: StoredReviewItem = {
      targetId: item.targetId, targetRevision: item.targetRevision, conceptId: item.conceptId, level: item.level,
      recallOnly: item.recallOnly, reason: item.reason, estimatedDurationSeconds: item.estimatedDurationSeconds,
    };
    const group = proposals.find((entry) => entry.projectId === projectId);
    if (group) group.items.push(stored);
    else proposals.push({ projectId, items: [stored] });
  }
  // A sampled priority target without a ready item: Exercises is asked once for it, after this transaction, under the project's lock.
  // Recorded whether or not the version changes (a newly due target without an item leaves the proposals as they were).
  const askSamples = async () => {
    for (const sample of reentry ? composed.samplesWithoutItem : []) {
      await client.query(
        `INSERT INTO review_reentry_preparations (reentry_id, project_id, target_id, target_revision, level)
         SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (
           SELECT 1 FROM exercise_preparations WHERE project_id = $2 AND target_id = $3 AND target_revision = $4
             AND level = $5 AND purpose = 'study' AND status = 'pending'
         ) ON CONFLICT DO NOTHING`,
        [reentry!.id, sample.projectId, sample.targetId, sample.targetRevision, sample.level],
      );
    }
  };

  const current = await currentPlanRow(client, input.accountId);
  // A return always has a version of its own, even when its proposals equal the current ones; so does a policy migration (V14), which
  // regenerates the day's proposals nobody started from the migrated states.
  if (!reentry?.isNew && !input.policyMigration && current && current.plan_day === planDay && Number(current.budget_seconds) === budgetSeconds && current.time_zone === composed.timeZone) {
    const kept = await client.query<{ project_id: string; items: StoredReviewItem[] }>(
      "SELECT project_id, items FROM reviews WHERE plan_id = $1 AND status = 'proposed' ORDER BY rank", [current.id],
    );
    const fingerprint = (entries: readonly { projectId: string; items: readonly StoredReviewItem[] }[]) => JSON.stringify(entries.map(({ projectId, items }) => [
      projectId, items.map((item) => [item.targetId, item.targetRevision, item.conceptId, item.level, item.recallOnly, item.reason, item.estimatedDurationSeconds]),
    ]));
    if (fingerprint(kept.rows.map((row) => ({ projectId: row.project_id, items: row.items }))) === fingerprint(proposals)) {
      await askSamples();
      return Number(current.version);
    }
  }

  const version = (current ? Number(current.version) : 0) + 1;
  // V09: the plans of the days of a distribution's horizon name its return; the one that opens such a day says it follows it.
  const distributionReentryId = distribution?.onDay.withinHorizon ? distribution.reentryId : null;
  const trigger = reentry?.isNew ? 'reentry' : !current || current.plan_day !== planDay ? (distributionReentryId ? 'reentry_distribution' : 'new_day')
    : input.policyMigration ? 'policy_migration' : input.durationChanged ? 'duration_changed' : 'facts_changed';
  const planId = randomUUID();
  await client.query(
    `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need, reentry_id)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11::jsonb, $12)`,
    [planId, input.accountId, version, planDay, composed.timeZone, input.now, budgetSeconds, composed.availableSeconds, composed.rulesVersion, trigger, JSON.stringify(composed.need), distributionReentryId],
  );
  // Only the day's proposals nobody started are replaced; an earlier day is never rewritten.
  await client.query("UPDATE reviews SET status = 'superseded' WHERE account_id = $1 AND plan_day = $2::date AND status = 'proposed'", [input.accountId, planDay]);
  for (const [rank, proposal] of proposals.entries()) {
    await client.query(
      `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds)
       VALUES ($1, $2, $3, $4, $5::date, $6, 'proposed', $7::jsonb, $8)`,
      [randomUUID(), input.accountId, proposal.projectId, planId, planDay, rank, JSON.stringify(proposal.items),
        proposal.items.reduce((sum, item) => sum + item.estimatedDurationSeconds, 0)],
    );
  }
  if (reentry?.isNew) {
    await client.query(
      `INSERT INTO review_reentries (id, account_id, reference_activity_id, reference_activity_at, reference_project_id, reference_node_id, occurred_at, plan_id, plan_day)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::date)`,
      [reentry.id, input.accountId, reentry.activityId, reentry.activityAt, reentry.order.projectId, reentry.nodeId, input.now, planId, planDay],
    );
  }
  await askSamples();
  return version;
}

interface DayReentry {
  readonly id: string;
  readonly isNew: boolean;
  readonly activityId: string;
  readonly activityAt: string;
  readonly nodeId: string | null;
  readonly order: ReviewReentryOrder;
}

/**
 * The return that orders the day's plan: the one already recorded for this day, or a new one when the learner's last effective study
 * activity is beyond the significant pause and no return answers it yet. Without any study it is a first access, never a return. The
 * reference node is the roadmap concept of the activity's targets, when they name exactly one; its prerequisites come first.
 */
async function dayReentry(client: PoolClient, input: { readonly accountId: string; readonly now: Date; readonly settings: ReviewPlanSettings }, planDay: string): Promise<DayReentry | null> {
  const day = await recordedDayReentry(client, input.accountId, planDay);
  if (day) return day;
  const activity = await readLastStudyActivity(client, input.accountId);
  if (!activity || classifyPause(activity.occurredAt, input.now, input.settings.significantPauseHours) !== 'significant_pause') return null;
  const answered = await client.query('SELECT 1 FROM review_reentries WHERE account_id = $1 AND reference_activity_id = $2', [input.accountId, activity.activityId]);
  if (answered.rowCount) return null;
  const nodeId = await activityNode(client, activity.projectId, activity.targetIds);
  return {
    id: randomUUID(), isNew: true, activityId: activity.activityId, activityAt: activity.occurredAt, nodeId,
    order: { projectId: activity.projectId, prerequisiteConceptIds: await nodePrerequisites(client, activity.projectId, nodeId) },
  };
}

/** The return already recorded for the learner's plan day, read only: it never records one. */
async function recordedDayReentry(client: Queryable, accountId: string, planDay: string): Promise<DayReentry | null> {
  const recorded = await client.query<{ id: string; reference_activity_id: string; reference_activity_at: Date; reference_project_id: string; reference_node_id: string | null }>(
    `SELECT id, reference_activity_id, reference_activity_at, reference_project_id, reference_node_id FROM review_reentries
     WHERE account_id = $1 AND plan_day = $2::date ORDER BY occurred_at DESC LIMIT 1`, [accountId, planDay],
  );
  const day = recorded.rows[0];
  if (!day) return null;
  return {
    id: day.id, isNew: false, activityId: day.reference_activity_id, activityAt: day.reference_activity_at.toISOString(), nodeId: day.reference_node_id,
    order: { projectId: day.reference_project_id, prerequisiteConceptIds: await nodePrerequisites(client, day.reference_project_id, day.reference_node_id) },
  };
}

interface DistributionRow { id: string; reentry_id: string; version: number; horizon_days: number; first_day: string; last_day: string; priority_concepts: { projectId: string; conceptId: string }[]; recorded_at: Date }

const distributionColumns = 'd.id, d.reentry_id, d.version, d.horizon_days, d.first_day::text AS first_day, d.last_day::text AS last_day, d.priority_concepts, d.recorded_at';

/** A stored distribution as the engine reads it: every day of its horizon, in order, and the excess beyond it. */
async function readDistribution(client: Queryable, row: DistributionRow): Promise<ReentryDistribution> {
  const items = await client.query<{ project_id: string; target_id: string; target_revision: string; concept_id: string; plan_day: string | null; estimated_seconds: number }>(
    `SELECT project_id, target_id, target_revision, concept_id, plan_day::text AS plan_day, estimated_seconds FROM review_reentry_distribution_items
     WHERE distribution_id = $1 ORDER BY rank`, [row.id],
  );
  const reviews = items.rows.map((item) => ({
    planDay: item.plan_day,
    review: { projectId: item.project_id, targetId: item.target_id, targetRevision: item.target_revision, conceptId: item.concept_id, estimatedDurationSeconds: Number(item.estimated_seconds) } satisfies DistributedReview,
  }));
  const days = Array.from({ length: Number(row.horizon_days) }, (_, index) => {
    const planDay = planDayAfter(row.first_day, index);
    const dayItems = reviews.filter((entry) => entry.planDay === planDay).map(({ review }) => review);
    return { planDay, items: dayItems, estimatedSeconds: dayItems.reduce((sum, item) => sum + item.estimatedDurationSeconds, 0) };
  });
  return { horizonDays: Number(row.horizon_days), days, deferred: reviews.filter((entry) => entry.planDay === null).map(({ review }) => review), priorityConcepts: row.priority_concepts };
}

/**
 * V09: how the last distribution of the learner's latest return up to `planDay` shapes that day; null when none does (no return, no
 * graded sample yet, or a day after the horizon).
 */
async function dayDistribution(client: Queryable, accountId: string, planDay: string): Promise<{ readonly reentryId: string; readonly onDay: ReentryDistributionOnDay } | null> {
  const latest = await client.query<DistributionRow>(
    `SELECT ${distributionColumns} FROM review_reentry_distributions d
     WHERE d.reentry_id = (SELECT id FROM review_reentries WHERE account_id = $1 AND plan_day <= $2::date ORDER BY plan_day DESC, occurred_at DESC LIMIT 1)
     ORDER BY d.version DESC LIMIT 1`, [accountId, planDay],
  );
  const row = latest.rows[0];
  if (!row) return null;
  const onDay = reentryDistributionOnDay(await readDistribution(client, row), planDay);
  return onDay ? { reentryId: row.reentry_id, onDay } : null;
}

/**
 * V09: once a sample of the learner's latest return is graded (in time or late, after a Reviewer failure), the other reviews its concept
 * needs are spread over the days of the horizon within each day's budget less its ordinary reviews, the excess left in the queue beyond
 * the horizon, and the concepts of a failed or partial sample put first. It runs in the transaction that commits the grade, so a stop
 * never loses it; its fact is published after the commit (`publishReviewPlanFacts`, which every read of the plan completes too). A new
 * version only when that changes. Only the plan moves: no memory, `dueAt`, evidence or credit for any other target. Lock order: the
 * project the grade locked, then the learner, as every plan written while offering a review.
 */
export async function distributeReentryResiduals(client: PoolClient, input: { readonly exerciseId: string; readonly now: Date; readonly settings: ReviewPlanSettings }): Promise<void> {
  const owner = await client.query<{ account_id: string; reentry_id: string }>(
    `SELECT rv.account_id, re.id AS reentry_id FROM exercise_administrations a
     JOIN reviews rv ON rv.session_id = a.session_id AND rv.project_id = a.project_id AND rv.mode = 'ordinary'
     JOIN review_reentries re ON re.account_id = rv.account_id AND re.plan_day = rv.plan_day
     WHERE a.id = $1 ORDER BY re.occurred_at DESC LIMIT 1`, [input.exerciseId],
  );
  const found = owner.rows[0];
  if (!found) return;
  const accountId = found.account_id;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-plan:${accountId}`]);
  // Only the learner's latest return is distributed: a newer one has samples of its own.
  const latest = await client.query<{ id: string; plan_day: string }>(
    `SELECT re.id, re.plan_day::text AS plan_day FROM review_reentries re
     WHERE re.account_id = $1 ORDER BY re.plan_day DESC, re.occurred_at DESC LIMIT 1`, [accountId],
  );
  if (latest.rows[0]?.id !== found.reentry_id) return;
  const reviews = await client.query<{ project_id: string; session_id: string; items: StoredReviewItem[] }>(
    `SELECT project_id, session_id, items FROM reviews
     WHERE account_id = $1 AND plan_day = $2::date AND mode = 'ordinary' AND session_id IS NOT NULL AND status IN ('started', 'completed') ORDER BY project_id`,
    [accountId, latest.rows[0].plan_day],
  );
  const samples: ReentrySampleOutcome[] = [];
  for (const review of reviews.rows) {
    const graded = await client.query<{ target_id: string; outcome: ReentrySampleOutcome['outcome'] }>(
      `SELECT DISTINCT ON (a.target_id) a.target_id, e.outcome FROM exercise_administrations a JOIN exercise_evidences e ON e.exercise_id = a.id
       WHERE a.session_id = $1 AND a.project_id = $2 AND NOT e.after_clarification
         AND e.recall_outcome IN ('success', 'failure') AND e.fsrs_rating IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM evidence_contestations c WHERE c.evidence_id = e.id)
       ORDER BY a.target_id, e.created_at DESC`, [review.session_id, review.project_id],
    );
    for (const item of review.items) {
      const outcome = graded.rows.find((row) => row.target_id === item.targetId)?.outcome;
      samples.push({ projectId: review.project_id, targetId: item.targetId, conceptId: item.conceptId, outcome: outcome ?? null });
    }
  }
  const { planDay, timeZone } = await accountPlanDay(client, accountId, input.now);
  const held = await heldReviewTargets(client, accountId, planDay);
  // Every live project: the ordinary reviews of all of them take their place in each day.
  const candidates: ReviewPlanCandidate[] = [];
  const projects = await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id', [accountId]);
  for (const { id: projectId } of projects.rows) {
    if (await isProjectArchived(client, projectId)) continue;
    candidates.push(...(await projectCandidates(client, projectId, input.now)).filter((candidate) => !held.has(`${projectId}\u0000${candidate.targetId}`)));
  }
  const previousRow = (await client.query<DistributionRow>(
    `SELECT ${distributionColumns} FROM review_reentry_distributions d WHERE d.reentry_id = $1 ORDER BY d.version DESC LIMIT 1`, [found.reentry_id],
  )).rows[0];
  const distribution = distributeReentryReviews({
    now: input.now, timeZone, horizonDays: input.settings.reentryHorizonDays ?? 7,
    // A late grade on a day the previous version covers starts from that day: it never takes back the day's residuals or priority.
    firstDay: previousRow && previousRow.first_day <= planDay && planDay <= previousRow.last_day ? planDay : planDayAfter(planDay, 1),
    budgetSeconds: await readReviewBudgetSeconds(client, accountId, input.settings), candidates, samples,
  });
  const fingerprint = ({ days, deferred, priorityConcepts }: ReentryDistribution) => JSON.stringify([
    days.map(({ planDay: day, items }) => [day, items.map(({ projectId, targetId, targetRevision, estimatedDurationSeconds }) => [projectId, targetId, targetRevision, estimatedDurationSeconds])]),
    deferred.map(({ projectId, targetId, targetRevision }) => [projectId, targetId, targetRevision]),
    priorityConcepts.map(({ projectId, conceptId }) => [projectId, conceptId]),
  ]);
  const empty = distribution.deferred.length === 0 && distribution.priorityConcepts.length === 0 && distribution.days.every(({ items }) => items.length === 0);
  if (previousRow ? fingerprint(await readDistribution(client, previousRow)) === fingerprint(distribution) : empty) return;
  const distributionId = randomUUID();
  await client.query(
    `INSERT INTO review_reentry_distributions (id, reentry_id, account_id, version, recorded_at, horizon_days, first_day, last_day, priority_concepts)
     VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9::jsonb)`,
    [distributionId, found.reentry_id, accountId, (previousRow ? Number(previousRow.version) : 0) + 1, input.now, distribution.horizonDays,
      distribution.days[0]!.planDay, distribution.days.at(-1)!.planDay, JSON.stringify(distribution.priorityConcepts)],
  );
  const placed = [...distribution.days.flatMap((day) => day.items.map((review) => ({ review, planDay: day.planDay as string | null }))),
    ...distribution.deferred.map((review) => ({ review, planDay: null }))];
  for (const [rank, { review, planDay: day }] of placed.entries()) {
    await client.query(
      `INSERT INTO review_reentry_distribution_items (distribution_id, project_id, target_id, target_revision, concept_id, plan_day, rank, estimated_seconds)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7, $8)`,
      [distributionId, review.projectId, review.targetId, review.targetRevision, review.conceptId, day, rank, review.estimatedDurationSeconds],
    );
  }
}

/**
 * V09: the fact `review_reentry_distributed`, once per distribution and project, in the log of every project it places reviews of or
 * whose reviews the previous version placed (an empty share then). An archived project takes no fact (R14). Only distributions recorded
 * by V09 exist, so nothing earlier is published afterwards.
 */
async function publishReentryDistributions(pool: Pool, accountId: string, now: Date): Promise<void> {
  const pending = await pool.query<DistributionRow>(
    `SELECT ${distributionColumns} FROM review_reentry_distributions d WHERE d.account_id = $1 AND d.facts_published_at IS NULL ORDER BY d.recorded_at, d.version`, [accountId],
  );
  for (const row of pending.rows) {
    const distribution = await readDistribution(pool, row);
    const previous = await pool.query<{ project_id: string }>(
      `SELECT DISTINCT i.project_id FROM review_reentry_distribution_items i JOIN review_reentry_distributions p ON p.id = i.distribution_id
       WHERE p.reentry_id = $1 AND p.version = $2`, [row.reentry_id, Number(row.version) - 1],
    );
    const placed = [...distribution.days.flatMap(({ items }) => items), ...distribution.deferred];
    const projects = [...new Set([...placed.map(({ projectId }) => projectId), ...previous.rows.map(({ project_id }) => project_id)])].sort();
    for (const projectId of projects) {
      await underLiveProject(pool, projectId, async (client) => {
        if ((await client.query("SELECT 1 FROM project_events WHERE project_id = $1 AND event_type = 'review_reentry_distributed' AND refs->>'distributionId' = $2", [projectId, row.id])).rowCount) return;
        await appendProjectEvent(client, {
          projectId, type: 'review_reentry_distributed', now: row.recorded_at, refs: { projectId, reentryId: row.reentry_id, distributionId: row.id },
          data: {
            eventId: row.id, reentryEventId: row.reentry_id, horizonDays: distribution.horizonDays,
            days: distribution.days.map(({ planDay, items }) => {
              const own = items.filter((item) => item.projectId === projectId);
              return { planDay, targetIds: own.map(({ targetId }) => targetId), estimatedSeconds: own.reduce((sum, item) => sum + item.estimatedDurationSeconds, 0) };
            }),
            deferredTargetIds: distribution.deferred.filter((item) => item.projectId === projectId).map(({ targetId }) => targetId),
          },
        });
      });
    }
    await pool.query('UPDATE review_reentry_distributions SET facts_published_at = $2 WHERE id = $1 AND facts_published_at IS NULL', [row.id, now]);
  }
}

interface ApprovedRoadmap { concepts: { id: string; title: string; prerequisiteIds: string[] }[]; targets: { id: string; conceptId: string; revision: string; statement: string }[] }

async function approvedRoadmap(client: Queryable, projectId: string): Promise<ApprovedRoadmap | null> {
  const roadmap = await client.query<{ proposal: ApprovedRoadmap }>("SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId]);
  return roadmap.rows[0]?.proposal ?? null;
}

/** The roadmap concept the activity's targets belong to, when they name exactly one in the approved roadmap; otherwise none. */
async function activityNode(client: Queryable, projectId: string, targetIds: readonly string[]): Promise<string | null> {
  const roadmap = await approvedRoadmap(client, projectId);
  const concepts = new Set((roadmap?.targets ?? []).filter((target) => targetIds.includes(target.id)).map((target) => target.conceptId));
  return concepts.size === 1 ? [...concepts][0]! : null;
}

/** An archived project is out of every plan (R14): its node orders nothing. */
async function nodePrerequisites(client: Queryable, projectId: string, nodeId: string | null): Promise<string[]> {
  if (nodeId === null || await isProjectArchived(client, projectId)) return [];
  return conceptPrerequisites((await approvedRoadmap(client, projectId))?.concepts ?? [], nodeId);
}

export async function ensureReviewPlan(pool: Pool, input: { readonly accountId: string; readonly now: Date; readonly settings: ReviewPlanSettings }): Promise<number> {
  const client = await pool.connect();
  let version: number;
  try {
    await client.query('BEGIN');
    version = await ensureReviewPlanInTransaction(client, input);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
  await publishReviewPlanFacts(pool, input.accountId, input.now);
  return version;
}

interface PlanToPublish { id: string; version: number; plan_day: string; calculated_at: Date; time_zone: string; budget_seconds: number; trigger: string; reentry_id: string | null }

/** V12: the account of the project was deactivated before a fact or a request of its plan could follow. */
class AccountSuspended extends Error {}

/**
 * The persistent fact of every plan version, in the history of each project it concerns: the projects it proposes reviews for, with
 * their proposed targets and estimates, and the projects whose proposal of the day it removes, with an empty share. Each fact carries
 * the version, its day, the budget and the time zone. It is appended under the project's lock after the plan transaction,
 * once per version and project. A version is marked published once every project it concerns has its fact,
 * so any later read, on any later day, completes what a stop left. V07: a return's fact comes first, and the samples it left without a
 * ready item are asked of Exercises. V09: a distribution a stop left unpublished is published too, and the versions of the days of its
 * horizon name its return.
 */
export async function publishReviewPlanFacts(pool: Pool, accountId: string, now: Date): Promise<void> {
  try {
    await publishPendingReviewPlanFacts(pool, accountId, now);
  } catch (error) {
    // V12: the account was deactivated; what is left unpublished waits, intact, for the first read after the reactivation.
    if (!(error instanceof AccountSuspended)) throw error;
  }
}

async function publishPendingReviewPlanFacts(pool: Pool, accountId: string, now: Date): Promise<void> {
  await publishReentries(pool, accountId, now);
  await publishReentryDistributions(pool, accountId, now);
  await requestReentryPreparations(pool, accountId, now);
  const pending = await pool.query<PlanToPublish>(
    `SELECT p.id, p.version, p.plan_day::text AS plan_day, p.calculated_at, p.time_zone, p.budget_seconds, p.trigger, COALESCE(r.id, p.reentry_id) AS reentry_id
     FROM review_plans p LEFT JOIN review_reentries r ON r.plan_id = p.id
     WHERE p.account_id = $1 AND p.facts_published_at IS NULL ORDER BY p.version`, [accountId],
  );
  for (const plan of pending.rows) {
    const shares = await pool.query<{ project_id: string; items: StoredReviewItem[]; estimated_seconds: number }>(
      `SELECT r.project_id, r.items, r.estimated_seconds FROM reviews r WHERE r.plan_id = $1 AND r.mode = 'ordinary'
       UNION ALL
       SELECT before.project_id, '[]'::jsonb, 0 FROM reviews before JOIN review_plans previous ON previous.id = before.plan_id
       WHERE previous.account_id = $2 AND previous.version = $3 - 1 AND previous.plan_day = $4::date AND before.mode = 'ordinary' AND before.status = 'superseded'
         AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.plan_id = $1 AND r.project_id = before.project_id)
       ORDER BY 1`, [plan.id, accountId, Number(plan.version), plan.plan_day],
    );
    for (const share of shares.rows) await publishPlanShare(pool, plan, share.project_id, share.items, Number(share.estimated_seconds));
    await pool.query('UPDATE review_plans SET facts_published_at = $2 WHERE id = $1 AND facts_published_at IS NULL', [plan.id, now]);
  }
}

async function publishPlanShare(pool: Pool, plan: PlanToPublish, projectId: string, items: readonly StoredReviewItem[], estimatedSeconds: number): Promise<void> {
  const published = "SELECT 1 FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned' AND refs->>'planId' = $2";
  if ((await pool.query(published, [projectId, plan.id])).rowCount) return;
  // An archived project announces nothing more (R14): its share of a later plan is never published.
  await underLiveProject(pool, projectId, async (client) => {
    if ((await client.query(published, [projectId, plan.id])).rowCount) return;
    await appendProjectEvent(client, {
      projectId, type: 'review_plan_versioned', now: plan.calculated_at, refs: { projectId, planId: plan.id },
      data: {
        version: Number(plan.version), planDay: plan.plan_day, calculatedAt: plan.calculated_at.toISOString(), budgetSeconds: Number(plan.budget_seconds), timeZone: plan.time_zone,
        trigger: plan.trigger, ...(plan.reentry_id ? { reentryEventId: plan.reentry_id } : {}), estimatedSeconds, items: items.map(publicItem),
      },
    });
  });
}

/**
 * Runs `body` under the project's row lock; an archived or erased project takes no fact (R14). Returns whether the body ran. V12: the
 * account's row, shared under the same lock, is checked right before the effect: a deactivated account takes no fact and no request
 * (`AccountSuspended`), and a deactivation waits for a fact being written.
 */
async function underLiveProject(pool: Pool, projectId: string, body: (client: PoolClient) => Promise<void>): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const project = await client.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    if (!project.rowCount || await isProjectArchived(client, projectId)) {
      await client.query('ROLLBACK');
      return false;
    }
    if (!(await client.query('SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE', [project.rows[0]!.account_id])).rowCount) {
      throw new AccountSuspended('The account was deactivated.');
    }
    await body(client);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * V07: the fact `review_reentry_recorded`, once per return, in the log of the project of the last effective study activity. A return of
 * an archived project is recorded without a fact (R14). Only returns recorded by V07 exist, so nothing earlier is published afterwards.
 */
async function publishReentries(pool: Pool, accountId: string, now: Date): Promise<void> {
  const pending = await pool.query<{ id: string; reference_activity_id: string; reference_project_id: string; reference_node_id: string | null; occurred_at: Date; version: number; plan_day: string }>(
    `SELECT r.id, r.reference_activity_id, r.reference_project_id, r.reference_node_id, r.occurred_at, p.version, r.plan_day::text AS plan_day
     FROM review_reentries r JOIN review_plans p ON p.id = r.plan_id
     WHERE r.account_id = $1 AND r.facts_published_at IS NULL ORDER BY r.occurred_at`, [accountId],
  );
  for (const reentry of pending.rows) {
    const projectId = reentry.reference_project_id;
    await underLiveProject(pool, projectId, async (client) => {
      if ((await client.query("SELECT 1 FROM project_events WHERE project_id = $1 AND event_type = 'review_reentry_recorded' AND refs->>'reentryId' = $2", [projectId, reentry.id])).rowCount) return;
      await appendProjectEvent(client, {
        projectId, type: 'review_reentry_recorded', now: reentry.occurred_at, refs: { projectId, reentryId: reentry.id },
        data: {
          eventId: reentry.id, occurredAt: reentry.occurred_at.toISOString(), referenceActivityId: reentry.reference_activity_id,
          referenceProjectId: projectId, referenceNodeId: reentry.reference_node_id, planVersion: Number(reentry.version), planDay: reentry.plan_day,
        },
      });
    });
    await pool.query('UPDATE review_reentries SET facts_published_at = $2 WHERE id = $1 AND facts_published_at IS NULL', [reentry.id, now]);
  }
}

/**
 * V07: the sampled priority targets of the day's return that no ready item served are asked of Exercises once each, as interactive
 * work on the real path of generation and validation. A hold or a failure of an earlier request refuses a new one
 * (`requestExercisePreparation`), and the plan never asks twice: waiting, unavailability, `hold` or a failure produce no outcome.
 * Requests of an earlier day are dropped: that return's plan is over.
 */
async function requestReentryPreparations(pool: Pool, accountId: string, now: Date): Promise<void> {
  const { planDay } = await accountPlanDay(pool, accountId, now);
  await pool.query(
    `UPDATE review_reentry_preparations q SET requested_at = $3 FROM review_reentries r
     WHERE r.id = q.reentry_id AND r.account_id = $1 AND r.plan_day < $2::date AND q.requested_at IS NULL`, [accountId, planDay, now],
  );
  const pending = await pool.query<{ reentry_id: string; project_id: string; target_id: string; target_revision: string; level: 1 | 2 | 3 }>(
    `SELECT q.reentry_id, q.project_id, q.target_id, q.target_revision, q.level FROM review_reentry_preparations q JOIN review_reentries r ON r.id = q.reentry_id
     WHERE r.account_id = $1 AND r.plan_day = $2::date AND q.requested_at IS NULL ORDER BY q.project_id, q.target_id`, [accountId, planDay],
  );
  const unclaimed = 'reentry_id = $1 AND project_id = $2 AND target_id = $3 AND target_revision = $4 AND level = $5 AND requested_at IS NULL';
  const mark = `UPDATE review_reentry_preparations SET work_id = $6, requested_at = $7 WHERE ${unclaimed}`;
  for (const { reentry_id: reentryId, project_id: projectId, target_id: targetId, target_revision: revision, level } of pending.rows) {
    const ran = await underLiveProject(pool, projectId, async (client) => {
      const locked = await client.query(`SELECT 1 FROM review_reentry_preparations WHERE ${unclaimed} FOR UPDATE`, [reentryId, projectId, targetId, revision, level]);
      if (!locked.rowCount) return;
      const roadmap = await client.query<{ version: number; proposal: ApprovedRoadmap }>("SELECT version, proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId]);
      const target = roadmap.rows[0]?.proposal.targets.find((entry) => entry.id === targetId && entry.revision === revision);
      // E18: a target held for review gets no automatic preparation, and the plan's request is automatic (no learner is waiting on it).
      const underReview = await isTargetUnderReview(client, { projectId, targetId, targetRevision: revision, level });
      const commandId = randomUUID();
      const workId = target && !underReview
        ? await requestExercisePreparation(client, {
          accountId, projectId, commandId, now, target: { id: targetId, revision, statement: target.statement },
          level, roadmapVersion: Number(roadmap.rows[0]!.version), priority: 'interactive', unattended: true,
        })
        : null;
      // Another flow started between the plan and the project lock. Its draft may not measure recall.
      // Leave its cause intact and let the next plan ask again only if the sample is still missing.
      if (workId && !(await client.query('SELECT 1 FROM work_items WHERE id = $1 AND command_id = $2', [workId, commandId])).rowCount) {
        await client.query(`DELETE FROM review_reentry_preparations WHERE ${unclaimed}`, [reentryId, projectId, targetId, revision, level]);
        return;
      }
      await client.query(mark, [reentryId, projectId, targetId, revision, level, workId, now]);
    });
    if (!ran) await pool.query(mark, [reentryId, projectId, targetId, revision, level, null, now]);
  }
}

/** Read-only lookup, safe under the project lock; callers refresh the plan before opening that transaction. */
export async function hasPlannedReview(client: Queryable, accountId: string, now: Date): Promise<boolean> {
  const { planDay } = await accountPlanDay(client, accountId, now);
  const proposed = await client.query(
    `SELECT 1 FROM reviews r JOIN review_plans p ON p.id=r.plan_id
     WHERE p.account_id=$1 AND p.version=(SELECT max(version) FROM review_plans WHERE account_id=$1)
       AND p.plan_day=$2::date AND r.mode='ordinary' AND r.status='proposed' LIMIT 1`, [accountId, planDay],
  );
  return proposed.rowCount === 1;
}

const publicItem = (item: StoredReviewItem) => ({
  targetId: item.targetId, targetRevision: item.targetRevision, conceptId: item.conceptId, level: item.level,
  reason: item.reason, estimatedDurationSeconds: item.estimatedDurationSeconds,
});
export { publicItem as publicReviewItem };

/**
 * The learner's current plan: the day's started and completed reviews, then the current proposals in queue order. Version and proposals
 * come from one snapshot of the database: a plan published meanwhile never pairs a version with another version's proposals.
 */
export async function readReviewPlanView(pool: Pool, accountId: string, now: Date): Promise<Record<string, unknown> | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const view = await planView(client, accountId, now);
    await client.query('COMMIT');
    return view;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function planView(client: PoolClient, accountId: string, now: Date): Promise<Record<string, unknown> | null> {
  const plan = await client.query<{ id: string; version: number; plan_day: string; time_zone: string; calculated_at: Date; budget_seconds: number }>(
    'SELECT id, version, plan_day::text AS plan_day, time_zone, calculated_at, budget_seconds FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [accountId],
  );
  const current = plan.rows[0];
  if (!current) return null;
  const reviews = await client.query<{ id: string; project_id: string; status: 'proposed' | 'started' | 'completed'; items: StoredReviewItem[]; estimated_seconds: number }>(
    `SELECT id, project_id, status, items, estimated_seconds FROM reviews
     WHERE account_id = $1 AND plan_day = $2::date AND mode = 'ordinary' AND (status IN ('started', 'completed') OR (plan_id = $3 AND status = 'proposed'))
     ORDER BY CASE WHEN status = 'proposed' THEN 1 ELSE 0 END, started_at NULLS LAST, rank, id`,
    [accountId, current.plan_day, current.id],
  );
  const projects = [];
  for (const review of reviews.rows) {
    if (await isProjectArchived(client, review.project_id)) continue;
    projects.push({
      projectId: review.project_id,
      reviewId: review.id,
      status: review.status,
      estimatedSeconds: Number(review.estimated_seconds),
      items: review.items.map(publicItem),
    });
  }
  // The sessions of the day, whatever their mode, stay apart from the plan: the quick session and a continuation have no share of it.
  const started = await client.query<{ id: string; project_id: string; status: string; position: number; items: StoredReviewItem[]; session_id: string; estimated_seconds: number }>(
    "SELECT id, project_id, status, position, items, session_id, estimated_seconds FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND status IN ('started', 'completed') AND session_id IS NOT NULL ORDER BY started_at, id", [accountId, current.plan_day],
  );
  const sessions = [];
  let openQuickProjectId: string | null = null;
  for (const review of started.rows) {
    if (await isProjectArchived(client, review.project_id)) continue;
    const summary = await reviewSessionSummary(client, review.id);
    if (!summary) continue;
    // V05: the offer that stands before the session's next trial, as of `now`.
    sessions.push({ ...summary, explainAgain: await reviewExplainAgain(client, review, now) });
    if (summary.mode === 'quick' && summary.status === 'active') openQuickProjectId ??= review.project_id;
  }
  // The queue as it is now, in the day's order (a return's on its day): the head project for the quick session, and why an empty plan is empty.
  const queue = !openQuickProjectId || projects.length === 0 ? await readReviewQueue(client, accountId, now, 'any', true) : null;
  const quickReviewProjectId = openQuickProjectId ?? queue!.items[0]?.projectId ?? queue!.firstLiveProjectId;
  let emptyReason: 'queue_empty' | 'over_budget' | 'no_exercises' | null = null;
  if (queue && projects.length === 0) {
    emptyReason = queue.items.length > 0 ? 'over_budget' : queue.need.some((entry) => !entry.plannable) ? 'no_exercises' : 'queue_empty';
  }
  // V10: the learner's «se… allora» plan, one line of «Oggi» with «Modifica»; none until a plan is saved.
  const returnPlan = (await client.query<{ plan_text: string; updated_at: Date }>(
    'SELECT plan_text, updated_at FROM learner_return_plans WHERE account_id = $1 AND plan_text IS NOT NULL', [accountId],
  )).rows[0];
  return {
    version: Number(current.version),
    planDay: current.plan_day,
    calculatedAt: current.calculated_at.toISOString(),
    budgetSeconds: Number(current.budget_seconds),
    timeZone: current.time_zone,
    totalEstimatedSeconds: projects.reduce((sum, project) => sum + project.estimatedSeconds, 0),
    projects,
    emptyReason,
    quickReviewAvailable: quickReviewProjectId !== null,
    quickReviewProjectId,
    sessions,
    returnPlan: returnPlan ? { text: returnPlan.plan_text, updatedAt: returnPlan.updated_at.toISOString() } : null,
    ...await planReentryViews(client, accountId, current.plan_day, current.time_zone, projects),
  };
}

interface ReentryRow { id: string; plan_day: string; occurred_at: Date; reference_project_id: string; reference_node_id: string | null }

/**
 * The learner's latest return up to the plan day, read once: the reason of the day's order (V07, only on the return's day) and the
 * reviews its graded samples spread (V11).
 */
async function planReentryViews(
  client: PoolClient, accountId: string, planDay: string, timeZone: string, projects: readonly { projectId: string; items: readonly { conceptId: string }[] }[],
): Promise<{ reentry: Record<string, unknown> | null; distributedReviews: { projectId: string; conceptIds: string[]; deferredConceptIds: string[] }[] }> {
  const latest = (await client.query<ReentryRow>(
    `SELECT id, plan_day::text AS plan_day, occurred_at, reference_project_id, reference_node_id FROM review_reentries
     WHERE account_id = $1 AND plan_day <= $2::date ORDER BY plan_day DESC, occurred_at DESC LIMIT 1`, [accountId, planDay],
  )).rows[0];
  if (!latest) return { reentry: null, distributedReviews: [] };
  return {
    reentry: latest.plan_day === planDay ? await planReentry(client, latest, projects) : null,
    distributedReviews: await distributedReviews(client, latest, planDay, timeZone),
  };
}

/**
 * V11: the projects whose other reviews the last distribution of a return places within the horizon or leaves in the queue beyond it,
 * with their concepts in the distribution's order: the review says it in words. On the return's day, and on the day a late grade made
 * that distribution; nothing on the other days. Archived projects say nothing (R14).
 */
async function distributedReviews(client: PoolClient, reentry: ReentryRow, planDay: string, timeZone: string): Promise<{ projectId: string; conceptIds: string[]; deferredConceptIds: string[] }[]> {
  const items = await client.query<{ project_id: string; concept_id: string; placed: boolean }>(
    `SELECT i.project_id, i.concept_id, i.plan_day IS NOT NULL AS placed FROM review_reentry_distribution_items i
     WHERE i.distribution_id = (
       SELECT d.id FROM review_reentry_distributions d WHERE d.reentry_id = $1
         AND ($2::date = $3::date OR (d.recorded_at AT TIME ZONE $4)::date = $3::date)
       ORDER BY d.version DESC LIMIT 1)
     ORDER BY i.rank`, [reentry.id, reentry.plan_day, planDay, timeZone],
  );
  const byProject = new Map<string, { projectId: string; conceptIds: string[]; deferredConceptIds: string[] }>();
  for (const item of items.rows) {
    const entry = byProject.get(item.project_id) ?? { projectId: item.project_id, conceptIds: [], deferredConceptIds: [] };
    const concepts = item.placed ? entry.conceptIds : entry.deferredConceptIds;
    if (!concepts.includes(item.concept_id)) concepts.push(item.concept_id);
    byProject.set(item.project_id, entry);
  }
  const result = [];
  for (const entry of byProject.values()) if (!await isProjectArchived(client, entry.projectId)) result.push(entry);
  return result;
}

/**
 * V07: the return that ordered the day's plan, as the ordinary view may say it: no label of its own, only the reason of the order,
 * «Partendo da ciò che serve per Join.», when the plan does start from the prerequisites of the reference node. A return whose project
 * is archived no longer explains anything (R14).
 */
async function planReentry(client: PoolClient, reentry: ReentryRow, projects: readonly { projectId: string; items: readonly { conceptId: string }[] }[]): Promise<Record<string, unknown> | null> {
  if (await isProjectArchived(client, reentry.reference_project_id)) return null;
  const roadmap = await approvedRoadmap(client, reentry.reference_project_id);
  const node = roadmap?.concepts.find((concept) => concept.id === reentry.reference_node_id);
  const prerequisites = node ? new Set(conceptPrerequisites(roadmap!.concepts, node.id)) : new Set<string>();
  const startsFromThem = projects.some((project) => project.projectId === reentry.reference_project_id && project.items.some((item) => prerequisites.has(item.conceptId)));
  return {
    eventId: reentry.id,
    occurredAt: reentry.occurred_at.toISOString(),
    referenceProjectId: reentry.reference_project_id,
    referenceNodeId: reentry.reference_node_id,
    orderReason: node && startsFromThem ? `Partendo da ciò che serve per ${node.title}.` : null,
  };
}

/**
 * Runs a command of the learner that belongs to no project, once per commandId: a retry replays the receipt, another payload under the
 * same commandId is refused. The commandId is shared with the project commands. A refusal of the body leaves nothing behind.
 */
export async function runLearnerCommand<R, F extends { readonly kind: string } = never>(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly commandType: string; readonly payload: Record<string, unknown>; readonly now: Date },
  body: (client: PoolClient) => Promise<{ readonly kind: 'completed'; readonly receipt: R } | F>,
): Promise<LearnerCommandResult<R, F>> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const account = (await client.query<{ deactivated_at: Date | null; password_change_required: boolean }>(
      'SELECT deactivated_at, password_change_required FROM accounts WHERE id = $1 FOR SHARE', [input.accountId],
    )).rows[0];
    if (!account || account.deactivated_at || account.password_change_required) {
      await client.query('ROLLBACK');
      return { kind: 'account_blocked', error: !account || account.deactivated_at ? 'account_deactivated' : 'password_change_required' };
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`assessment-command:${input.accountId}:${input.commandId}`]);
    const prior = await client.query<{ command_type: string; payload: Record<string, unknown>; receipt: R }>(
      'SELECT command_type, payload, receipt FROM learner_commands WHERE account_id = $1 AND command_id = $2', [input.accountId, input.commandId],
    );
    const usedByProject = await client.query('SELECT 1 FROM commands WHERE account_id = $1 AND command_id = $2', [input.accountId, input.commandId]);
    const previous = prior.rows[0];
    if (previous || usedByProject.rowCount) {
      await client.query('ROLLBACK');
      return previous && previous.command_type === input.commandType && canonicalJson(previous.payload) === canonicalJson(input.payload)
        ? { kind: 'completed', receipt: previous.receipt }
        : { kind: 'command_id_reused' };
    }
    const outcome = await body(client);
    if (outcome.kind !== 'completed') {
      await client.query('ROLLBACK');
      return outcome;
    }
    const completed = outcome as { readonly kind: 'completed'; readonly receipt: R };
    await client.query(
      `INSERT INTO learner_commands (account_id, command_id, command_type, payload, receipt, completed_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
      [input.accountId, input.commandId, input.commandType, JSON.stringify(input.payload), JSON.stringify(completed.receipt), input.now],
    );
    await client.query('COMMIT');
    return completed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/** «Durata preferita delle review»: the day's plan follows the new budget in the same transaction. */
export async function setReviewDuration(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly minutes: number; readonly now: Date; readonly settings: ReviewPlanSettings },
): Promise<LearnerCommandOutcome> {
  return runLearnerCommand<Extract<LearnerCommandOutcome, { kind: 'completed' }>['receipt']>(pool, { ...input, commandType: 'set_review_duration', payload: { minutes: input.minutes } }, async (client) => {
    await client.query(
      `INSERT INTO learner_review_preferences (account_id, duration_minutes, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET duration_minutes = EXCLUDED.duration_minutes, updated_at = EXCLUDED.updated_at`,
      [input.accountId, input.minutes, input.now],
    );
    const planVersion = await ensureReviewPlanInTransaction(client, { accountId: input.accountId, now: input.now, settings: input.settings, durationChanged: true });
    return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, planVersion, completedAt: input.now.toISOString() } };
  }).then(async (outcome) => {
    if (outcome.kind === 'completed') await publishReviewPlanFacts(pool, input.accountId, input.now);
    return outcome;
  });
}

const OVER_BUDGET_NOTICE = 'Questa prosecuzione supera il tempo per il ripasso di oggi: la scelgo io, non è parte del piano.';

/**
 * One review session as the plan lists it and its start fact records it: the mode, the time it was given and the one it was estimated,
 * the targets and the review rows. The ordinary plan, the quick session and a voluntary continuation stay distinct.
 */
export async function reviewSessionSummary(client: Queryable, reviewId: string): Promise<Record<string, unknown> | null> {
  const row = (await client.query<{
    id: string; project_id: string; mode: 'ordinary' | 'quick' | 'voluntary'; status: string; items: StoredReviewItem[]; estimated_seconds: number; session_id: string;
    started_at: Date; budget_seconds: number; budget_exceeded: boolean; parent_session_id: string | null;
  }>(
    `SELECT r.id, r.project_id, r.mode, r.status, r.items, r.estimated_seconds, r.session_id, r.started_at, r.budget_exceeded,
            COALESCE(r.budget_seconds, p.budget_seconds) AS budget_seconds,
            (SELECT parent.session_id FROM reviews parent WHERE parent.id = r.parent_review_id) AS parent_session_id
     FROM reviews r JOIN review_plans p ON p.id = r.plan_id
     WHERE r.id = $1 AND r.session_id IS NOT NULL AND r.status IN ('started', 'completed')`, [reviewId],
  )).rows[0];
  if (!row) return null;
  return {
    sessionId: row.session_id,
    projectId: row.project_id,
    mode: row.mode,
    status: row.status === 'completed' ? 'completed' : 'active',
    budgetSeconds: Number(row.budget_seconds),
    estimatedDurationSeconds: Number(row.estimated_seconds),
    budgetExceeded: row.budget_exceeded,
    budgetNotice: row.budget_exceeded ? OVER_BUDGET_NOTICE : null,
    targetIds: row.items.map((item) => item.targetId),
    reviewIds: [row.id],
    startedAt: row.started_at.toISOString(),
    ...(row.parent_session_id ? { parentSessionId: row.parent_session_id } : {}),
  };
}


import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { composeReviewPlan, reviewPlanDay, type ExerciseItem, type ReconstructedMemoryState, type ReviewPlanCandidate, type ReviewReason } from '@mentat/engine';
import { canonicalJson } from './assessment';
import { calculateProjectLearning } from './learning-progress';
import { readObjectLifecycleEvent } from './object-lifecycle';
import { readLastExercise } from './exercise-administration';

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

export type LearnerCommandOutcome =
  | { readonly kind: 'completed'; readonly receipt: { status: 'completed'; commandId: string; planVersion: number; completedAt: string } }
  | { readonly kind: 'command_id_reused' }
  | { readonly kind: 'account_blocked'; readonly error: 'account_deactivated' | 'password_change_required' };

export interface ReviewPlanSettings {
  /** The instance's «Durata preferita delle review» before the learner chooses one. */
  readonly defaultBudgetSeconds: number;
}

/** The learner's day budget: the chosen duration, or the instance default. */
export async function readReviewBudgetSeconds(client: Queryable, accountId: string, settings: ReviewPlanSettings): Promise<number> {
  const preference = await client.query<{ duration_minutes: number }>('SELECT duration_minutes FROM learner_review_preferences WHERE account_id = $1', [accountId]);
  return preference.rows[0] ? Number(preference.rows[0].duration_minutes) * 60 : settings.defaultBudgetSeconds;
}

export async function isArchivedProject(client: Queryable, projectId: string): Promise<boolean> {
  return (await readObjectLifecycleEvent(client, { projectId, objectType: 'project', objectId: projectId }))?.transition === 'archived';
}

/**
 * The project's targets that may need a review now, as Fondamenta's queue reads them. Archived targets are no longer among the roadmap's
 * targets; a target engaged in an open administration or an evaluation is marked so and stays out of the queue.
 */
async function projectCandidates(client: Queryable, projectId: string, now: Date): Promise<ReviewPlanCandidate[]> {
  const roadmap = await client.query<{ proposal: { targets: { id: string; revision: string; conceptId: string; requiredLevel: 1 | 2 | 3 }[] } }>(
    "SELECT proposal FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId],
  );
  const targets = roadmap.rows[0]?.proposal.targets ?? [];
  if (targets.length === 0) return [];
  const learning = await calculateProjectLearning(client, projectId, now);
  const memories = await client.query<{ target_id: string; target_revision: string; memory: ReconstructedMemoryState }>(
    'SELECT target_id, target_revision, memory FROM target_memory_states WHERE project_id = $1', [projectId],
  );
  const engaged = await client.query<{ target_id: string; shown: boolean; evaluating: boolean }>(
    `SELECT a.target_id, bool_or(a.evaluation_status = 'awaiting_answer') AS shown,
            bool_or(a.evaluation_status = 'pending' OR EXISTS (SELECT 1 FROM exercise_evaluation_runs r WHERE r.exercise_id = a.id AND r.status = 'active')) AS evaluating
     FROM exercise_administrations a
     WHERE a.project_id = $1 AND (a.evaluation_status IN ('awaiting_answer', 'pending') OR EXISTS (SELECT 1 FROM exercise_evaluation_runs r WHERE r.exercise_id = a.id AND r.status = 'active'))
     GROUP BY a.target_id`, [projectId],
  );
  // The ready items: admitted, never retired. A review never waits for a preparation, so only these can be planned.
  const ready = await client.query<{ final_item: ExerciseItem }>(
    `SELECT p.final_item FROM exercise_preparations p
     WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)`, [projectId],
  );
  // Exercises never administers the project's last exercise again right away: the plan cannot count on its item.
  const lastItemId = (await readLastExercise(client, projectId))?.itemId;
  return targets.map((target): ReviewPlanCandidate => {
    const memory = memories.rows.find((row) => row.target_id === target.id && row.target_revision === target.revision)?.memory;
    const scheduled = memory?.status === 'scheduled' ? memory : null;
    const needsVerification = learning?.projections.targets.find((entry) => entry.targetId === target.id)?.needsVerification ?? false;
    const due = scheduled !== null && Date.parse(scheduled.dueAt) <= now.getTime();
    const level = needsVerification ? target.requiredLevel : 2;
    const recallOnly = due && level === 2;
    const durations = ready.rows.map(({ final_item }) => final_item)
      .filter((item) => item.knowledgeTarget === target.id && String(item.targetRevision) === target.revision && item.level === level
        && item.status === 'validated' && (!recallOnly || item.memoryMeasurement === 'recall') && item.itemId !== lastItemId)
      .map((item) => item.estimatedDurationSeconds);
    const engagement = engaged.rows.find((row) => row.target_id === target.id);
    return {
      projectId,
      targetId: target.id,
      targetRevision: target.revision,
      conceptId: target.conceptId,
      level,
      recallOnly,
      estimatedDurationSeconds: durations.length > 0 ? Math.max(...durations) : null,
      dueAt: scheduled?.dueAt ?? null,
      lastRecallAt: scheduled?.lastMemoryReviewAt ?? null,
      needsVerification,
      archived: false,
      hasActiveExercise: engagement?.shown === true,
      isBeingEvaluated: engagement?.evaluating === true,
    };
  });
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
 * Brings the learner's plan up to date with the current facts, in the caller's transaction: a new version only when the day, the budget
 * or the proposals change. Lock order: the learner, then the day's proposals; never a project row. Returns the current version.
 */
export async function ensureReviewPlanInTransaction(
  client: PoolClient,
  input: { readonly accountId: string; readonly now: Date; readonly settings: ReviewPlanSettings; readonly durationChanged?: boolean },
): Promise<number> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-plan:${input.accountId}`]);
  const { planDay, timeZone } = reviewPlanDay(input.now, null);
  // A request that read the clock before a later day was published (one held before this lock at midnight) changes nothing: the plan
  // never goes back a day, and an earlier day's proposals are never rewritten.
  const published = await currentPlanRow(client, input.accountId);
  if (published && published.plan_day > planDay) return Number(published.version);
  // A start claims its proposal with a row lock: waiting for it here makes the reads below see the review it started and its reservation.
  await client.query("SELECT id FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND status = 'proposed' FOR UPDATE", [input.accountId, planDay]);
  const taken = new Set((await client.query<{ project_id: string }>(
    "SELECT project_id FROM reviews WHERE account_id = $1 AND plan_day = $2::date AND status IN ('started', 'completed')", [input.accountId, planDay],
  )).rows.map((row) => row.project_id));
  const reserved = await client.query<{ reserved_seconds: number }>(
    'SELECT reserved_seconds FROM learner_review_budgets WHERE account_id = $1 AND budget_day = $2::date', [input.accountId, planDay],
  );
  const reservedSeconds = Number(reserved.rows[0]?.reserved_seconds ?? 0);
  // Reviews already started that day cannot be undone: a shorter duration chosen afterwards leaves the day at what they hold.
  const budgetSeconds = Math.max(await readReviewBudgetSeconds(client, input.accountId, input.settings), reservedSeconds);
  const projects = await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id', [input.accountId]);
  const candidates: ReviewPlanCandidate[] = [];
  for (const { id } of projects.rows) {
    // One review per project and day: once started, no reopening to chase a due date.
    if (taken.has(id) || await isArchivedProject(client, id)) continue;
    candidates.push(...await projectCandidates(client, id, input.now));
  }
  const composed = composeReviewPlan({ now: input.now, timeZone, budgetSeconds, reservedSeconds, candidates });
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

  const current = await currentPlanRow(client, input.accountId);
  if (current && current.plan_day === planDay && Number(current.budget_seconds) === budgetSeconds && current.time_zone === composed.timeZone) {
    const kept = await client.query<{ project_id: string; items: StoredReviewItem[] }>(
      "SELECT project_id, items FROM reviews WHERE plan_id = $1 AND status = 'proposed' ORDER BY rank", [current.id],
    );
    const fingerprint = (entries: readonly { projectId: string; items: readonly StoredReviewItem[] }[]) => JSON.stringify(entries.map(({ projectId, items }) => [
      projectId, items.map((item) => [item.targetId, item.targetRevision, item.conceptId, item.level, item.recallOnly, item.reason, item.estimatedDurationSeconds]),
    ]));
    if (fingerprint(kept.rows.map((row) => ({ projectId: row.project_id, items: row.items }))) === fingerprint(proposals)) return Number(current.version);
  }

  const version = (current ? Number(current.version) : 0) + 1;
  const trigger = !current || current.plan_day !== planDay ? 'new_day' : input.durationChanged ? 'duration_changed' : 'facts_changed';
  const planId = randomUUID();
  await client.query(
    `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need)
     VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, $9, $10, $11::jsonb)`,
    [planId, input.accountId, version, planDay, composed.timeZone, input.now, budgetSeconds, composed.availableSeconds, composed.rulesVersion, trigger, JSON.stringify(composed.need)],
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
  return version;
}

export async function ensureReviewPlan(pool: Pool, input: { readonly accountId: string; readonly now: Date; readonly settings: ReviewPlanSettings }): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const version = await ensureReviewPlanInTransaction(client, input);
    await client.query('COMMIT');
    return version;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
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
export async function readReviewPlanView(pool: Pool, accountId: string): Promise<Record<string, unknown> | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const view = await planView(client, accountId);
    await client.query('COMMIT');
    return view;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function planView(client: PoolClient, accountId: string): Promise<Record<string, unknown> | null> {
  const plan = await client.query<{ id: string; version: number; plan_day: string; time_zone: string; calculated_at: Date; budget_seconds: number }>(
    'SELECT id, version, plan_day::text AS plan_day, time_zone, calculated_at, budget_seconds FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [accountId],
  );
  const current = plan.rows[0];
  if (!current) return null;
  const reviews = await client.query<{ id: string; project_id: string; status: 'proposed' | 'started' | 'completed'; items: StoredReviewItem[]; estimated_seconds: number }>(
    `SELECT id, project_id, status, items, estimated_seconds FROM reviews
     WHERE account_id = $1 AND plan_day = $2::date AND (status IN ('started', 'completed') OR (plan_id = $3 AND status = 'proposed'))
     ORDER BY CASE WHEN status = 'proposed' THEN 1 ELSE 0 END, started_at NULLS LAST, rank, id`,
    [accountId, current.plan_day, current.id],
  );
  const projects = [];
  for (const review of reviews.rows) {
    if (await isArchivedProject(client, review.project_id)) continue;
    projects.push({
      projectId: review.project_id,
      reviewId: review.id,
      status: review.status,
      estimatedSeconds: Number(review.estimated_seconds),
      items: review.items.map(publicItem),
    });
  }
  return {
    version: Number(current.version),
    planDay: current.plan_day,
    calculatedAt: current.calculated_at.toISOString(),
    budgetSeconds: Number(current.budget_seconds),
    timeZone: current.time_zone,
    totalEstimatedSeconds: projects.reduce((sum, project) => sum + project.estimatedSeconds, 0),
    projects,
  };
}

/**
 * Runs a command of the learner that belongs to no project, once per commandId: a retry replays the receipt, another payload under the
 * same commandId is refused. The commandId is shared with the project commands.
 */
async function runLearnerCommand(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly commandType: string; readonly payload: Record<string, unknown>; readonly now: Date },
  body: (client: PoolClient) => Promise<Extract<LearnerCommandOutcome, { kind: 'completed' }>>,
): Promise<LearnerCommandOutcome> {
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
    const prior = await client.query<{ command_type: string; payload: Record<string, unknown>; receipt: Extract<LearnerCommandOutcome, { kind: 'completed' }>['receipt'] }>(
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
    await client.query(
      `INSERT INTO learner_commands (account_id, command_id, command_type, payload, receipt, completed_at)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6)`,
      [input.accountId, input.commandId, input.commandType, JSON.stringify(input.payload), JSON.stringify(outcome.receipt), input.now],
    );
    await client.query('COMMIT');
    return outcome;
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
  return runLearnerCommand(pool, { ...input, commandType: 'set_review_duration', payload: { minutes: input.minutes } }, async (client) => {
    await client.query(
      `INSERT INTO learner_review_preferences (account_id, duration_minutes, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (account_id) DO UPDATE SET duration_minutes = EXCLUDED.duration_minutes, updated_at = EXCLUDED.updated_at`,
      [input.accountId, input.minutes, input.now],
    );
    const planVersion = await ensureReviewPlanInTransaction(client, { accountId: input.accountId, now: input.now, settings: input.settings, durationChanged: true });
    return { kind: 'completed', receipt: { status: 'completed', commandId: input.commandId, planVersion, completedAt: input.now.toISOString() } };
  });
}

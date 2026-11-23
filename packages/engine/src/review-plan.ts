import { orderReviewQueue, planWithinBudget } from './budget';
import type { ReviewQueueCandidate } from './budget';

/** Rules of the daily review plan: Fondamenta's queue and budget over every project of the learner, one budget for all of them. */
export const REVIEW_PLAN_RULES_VERSION = 'review-plan-v1';
/** «Durata preferita delle review» when the learner never chose one; the instance may configure another initial value. */
export const DEFAULT_REVIEW_DURATION_MINUTES = 10;

export type ReviewReason = 'needs_verification' | 'due';

export interface ReviewPlanCandidate {
  readonly projectId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly conceptId: string;
  /** The level the review exercise is administered at: the required level for a reconfirmation, L2 for a due memory. */
  readonly level: 1 | 2 | 3;
  /** A due review at L2 considers only `recall` pool items. */
  readonly recallOnly: boolean;
  /** The longest ready item the review could administer, so the plan never under-estimates; null when no item is ready. */
  readonly estimatedDurationSeconds: number | null;
  readonly dueAt: string | null;
  readonly lastRecallAt: string | null;
  readonly needsVerification: boolean;
  readonly archived: boolean;
  readonly hasActiveExercise: boolean;
  readonly isBeingEvaluated: boolean;
}

export interface ReviewPlanItem {
  readonly projectId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly conceptId: string;
  readonly level: 1 | 2 | 3;
  readonly recallOnly: boolean;
  /** Why the target is proposed: the diagnostics explain a plan with it. */
  readonly reason: ReviewReason;
  readonly estimatedDurationSeconds: number;
}

/** One target that needed a review when the plan was computed, whether or not the budget let the plan propose it. */
export interface ReviewNeedFact {
  readonly projectId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly reason: ReviewReason;
  readonly dueAt: string | null;
  readonly relativeLateness: number;
  /** A ready item exists, so the target can be planned at all. */
  readonly plannable: boolean;
  readonly proposed: boolean;
}

export interface ComposeReviewPlanInput {
  readonly now: Date;
  /** The learner's zone; null or an unknown zone plans in UTC. */
  readonly timeZone: string | null;
  readonly budgetSeconds: number;
  /** What the learner's day already holds for started reviews: a new version plans only the rest. */
  readonly reservedSeconds: number;
  readonly candidates: readonly ReviewPlanCandidate[];
}

export interface ComposedReviewPlan {
  readonly rulesVersion: typeof REVIEW_PLAN_RULES_VERSION;
  readonly planDay: string;
  readonly timeZone: string;
  readonly calculatedAt: string;
  readonly budgetSeconds: number;
  readonly availableSeconds: number;
  readonly items: readonly ReviewPlanItem[];
  readonly totalEstimatedSeconds: number;
  /** The real need, kept for the metrics: never shown as a backlog in the ordinary view. */
  readonly need: readonly ReviewNeedFact[];
}

function isTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone });
    return true;
  } catch {
    return false;
  }
}

/** The learner's calendar day of `now`, in their zone or in UTC. */
export function reviewPlanDay(now: Date, timeZone: string | null): { readonly planDay: string; readonly timeZone: string } {
  const zone = timeZone !== null && isTimeZone(timeZone) ? timeZone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: 'year' | 'month' | 'day') => parts.find((entry) => entry.type === type)!.value;
  return { planDay: `${part('year')}-${part('month')}-${part('day')}`, timeZone: zone };
}

/**
 * The learner's daily review plan: Fondamenta's queue over the candidates of every project (targets are told apart per project, ties
 * still broken by `targetId`), then the budget left by the reviews already started that day. Planning never reads or moves `dueAt`
 * beyond ordering, and creates no evidence.
 */
export function composeReviewPlan(input: ComposeReviewPlanInput): ComposedReviewPlan {
  if (!Number.isFinite(input.budgetSeconds) || input.budgetSeconds < 0) throw new RangeError('Budget seconds must be a finite non-negative number.');
  const { planDay, timeZone } = reviewPlanDay(input.now, input.timeZone);
  const availableSeconds = Math.max(0, input.budgetSeconds - Math.max(0, input.reservedSeconds));
  // The queue key keeps `targetId` first, so equal lateness is still decided by the target, then by the project.
  const keyed = input.candidates.map((candidate) => ({
    ...candidate,
    key: `${candidate.targetId}\u0000${candidate.projectId}`,
  }));
  const ordered = orderReviewQueue(
    keyed.map((candidate): ReviewQueueCandidate & { readonly source: (typeof keyed)[number] } => ({
      targetId: candidate.key,
      estimatedDurationSeconds: candidate.estimatedDurationSeconds ?? 0,
      dueAt: candidate.dueAt,
      lastRecallAt: candidate.lastRecallAt,
      needsVerification: candidate.needsVerification,
      archived: candidate.archived,
      hasActiveExercise: candidate.hasActiveExercise,
      isBeingEvaluated: candidate.isBeingEvaluated,
      source: candidate,
    })),
    input.now,
  );
  const plannable = ordered.filter(({ candidate }) => candidate.source.estimatedDurationSeconds !== null);
  const selected = new Set(planWithinBudget(plannable, availableSeconds).selectedIds);
  const reason = (candidate: ReviewPlanCandidate): ReviewReason => candidate.needsVerification ? 'needs_verification' : 'due';
  const items = plannable
    .filter(({ candidate }) => selected.has(candidate.targetId))
    .map(({ candidate: { source } }): ReviewPlanItem => ({
      projectId: source.projectId,
      targetId: source.targetId,
      targetRevision: source.targetRevision,
      conceptId: source.conceptId,
      level: source.level,
      recallOnly: source.recallOnly,
      reason: reason(source),
      estimatedDurationSeconds: source.estimatedDurationSeconds!,
    }));
  return {
    rulesVersion: REVIEW_PLAN_RULES_VERSION,
    planDay,
    timeZone,
    calculatedAt: input.now.toISOString(),
    budgetSeconds: input.budgetSeconds,
    availableSeconds,
    items,
    totalEstimatedSeconds: items.reduce((sum, item) => sum + item.estimatedDurationSeconds, 0),
    need: ordered.map(({ candidate: { source }, relativeLateness }) => ({
      projectId: source.projectId,
      targetId: source.targetId,
      targetRevision: source.targetRevision,
      reason: reason(source),
      dueAt: source.dueAt,
      relativeLateness,
      plannable: source.estimatedDurationSeconds !== null,
      proposed: selected.has(source.key),
    })),
  };
}

/** The quick session: «una sessione lampo di due minuti». */
export const QUICK_REVIEW_SECONDS = 120;
const QUICK_REVIEW_MAX_ITEMS = 2;

export interface ReviewSelection {
  readonly projectId: string;
  readonly items: readonly ReviewPlanItem[];
  readonly estimatedSeconds: number;
}

function selection(projectId: string, items: readonly ReviewPlanItem[]): ReviewSelection | null {
  return items.length === 0 ? null : { projectId, items, estimatedSeconds: items.reduce((sum, item) => sum + item.estimatedDurationSeconds, 0) };
}

/**
 * The quick session picks from the head of the queue of the first project only: one or two reviews, in queue order, within two
 * minutes. A first review that does not fit leaves nothing: a shorter one of lower priority never jumps the queue.
 */
export function selectQuickReview(queue: readonly ReviewPlanItem[]): ReviewSelection | null {
  const head = queue[0]?.projectId;
  if (head === undefined) return null;
  const taken: ReviewPlanItem[] = [];
  let seconds = 0;
  for (const item of queue.filter((entry) => entry.projectId === head)) {
    if (taken.length >= QUICK_REVIEW_MAX_ITEMS || seconds + item.estimatedDurationSeconds > QUICK_REVIEW_SECONDS) break;
    taken.push(item);
    seconds += item.estimatedDurationSeconds;
  }
  return selection(head, taken);
}

/**
 * «Ripassa ancora»: after the plan within the budget the learner chooses more of the same project. The first review not yet done is
 * always taken, the next ones while the day budget holds; the session says it passes the budget.
 */
export function selectContinuationReview(queue: readonly ReviewPlanItem[], projectId: string, budgetSeconds: number, doneTargetIds: readonly string[]): ReviewSelection | null {
  const done = new Set(doneTargetIds);
  const taken: ReviewPlanItem[] = [];
  let seconds = 0;
  for (const item of queue.filter((entry) => entry.projectId === projectId && !done.has(entry.targetId))) {
    if (taken.length > 0 && seconds + item.estimatedDurationSeconds > budgetSeconds) break;
    taken.push(item);
    seconds += item.estimatedDurationSeconds;
  }
  return selection(projectId, taken);
}

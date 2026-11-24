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
  /**
   * V07: false when no item can come for a target without a ready one (held for review, last preparation in hold or failed, only
   * non-recall items for a recall): a return never samples it, so it takes no budget place. Absent means it can.
   */
  readonly itemObtainable?: boolean;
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
  /** V07: the plan of a return after a significant pause; absent for every other plan. */
  readonly reentry?: ReviewReentryOrder;
}

/** How a return orders the plan: the project of the learner's last effective study activity and the prerequisites of its node. */
export interface ReviewReentryOrder {
  readonly projectId: string;
  /** The direct and indirect prerequisites of the reference node in that project; empty without a unique reference node. */
  readonly prerequisiteConceptIds: readonly string[];
}

/** V07: the budget place of a sampled recall without a ready item when no ready item gives an estimate. */
export const REENTRY_SAMPLE_SECONDS = 60;

/** The priority target a return samples for a concept while no ready item serves it: Exercises is asked for one. */
export interface ReviewSampleWithoutItem {
  readonly projectId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly conceptId: string;
  readonly level: 1 | 2 | 3;
  readonly recallOnly: boolean;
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
  /** At a return, the sampled priority targets no ready item serves yet; empty for an ordinary plan. */
  readonly samplesWithoutItem: readonly ReviewSampleWithoutItem[];
}

/** The direct and indirect prerequisites of a roadmap node, without the node itself; an unknown node has none. */
export function conceptPrerequisites(concepts: readonly { readonly id: string; readonly prerequisiteIds: readonly string[] }[], nodeId: string): string[] {
  const byId = new Map(concepts.map((concept) => [concept.id, concept]));
  const found = new Set<string>();
  const pending = [...(byId.get(nodeId)?.prerequisiteIds ?? [])];
  for (let id = pending.shift(); id !== undefined; id = pending.shift()) {
    if (id === nodeId || found.has(id) || !byId.has(id)) continue;
    found.add(id);
    pending.push(...byId.get(id)!.prerequisiteIds);
  }
  return [...found];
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
  // V07: a return samples one recall per concept, on the priority target of the concept in the queue (one without a ready item keeps
  // the place, nothing replaces it), and puts the prerequisites of the reference node first; the rest keeps the ordinary global order.
  // A sample without an item takes its place in the budget too, at the shortest estimate of a ready item (REENTRY_SAMPLE_SECONDS when
  // none is ready): Exercises is asked only for the samples the budget lets in.
  const reentry = input.reentry;
  const sampled = reentry ? reentrySample(ordered, reentry) : ordered;
  const ready = ordered.flatMap(({ candidate }) => candidate.source.estimatedDurationSeconds ?? []);
  const sampleSeconds = ready.length > 0 ? Math.min(...ready) : REENTRY_SAMPLE_SECONDS;
  const budgeted = reentry
    ? sampled.map((entry) => entry.candidate.source.estimatedDurationSeconds === null ? { ...entry, estimatedDurationSeconds: sampleSeconds } : entry)
    : sampled.filter(({ candidate }) => candidate.source.estimatedDurationSeconds !== null);
  const selected = new Set(planWithinBudget(budgeted, availableSeconds).selectedIds);
  const reason = (candidate: ReviewPlanCandidate): ReviewReason => candidate.needsVerification ? 'needs_verification' : 'due';
  const inBudget = budgeted.filter(({ candidate }) => selected.has(candidate.targetId));
  const items = inBudget
    .filter(({ candidate }) => candidate.source.estimatedDurationSeconds !== null)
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
      proposed: selected.has(source.key) && source.estimatedDurationSeconds !== null,
    })),
    samplesWithoutItem: reentry
      ? inBudget.filter(({ candidate }) => candidate.source.estimatedDurationSeconds === null).map(({ candidate: { source } }) => ({
        projectId: source.projectId, targetId: source.targetId, targetRevision: source.targetRevision, conceptId: source.conceptId,
        level: source.level, recallOnly: source.recallOnly,
      }))
      : [],
  };
}

function reentrySample<E extends { readonly candidate: { readonly source: ReviewPlanCandidate } }>(ordered: readonly E[], reentry: ReviewReentryOrder): E[] {
  const concepts = new Set<string>();
  const samples = ordered.filter(({ candidate: { source } }) => {
    // A target no item can come for is never the concept's sample: the next target of the concept is, or none.
    if (source.estimatedDurationSeconds === null && source.itemObtainable === false) return false;
    const concept = `${source.projectId}\u0000${source.conceptId}`;
    if (concepts.has(concept)) return false;
    concepts.add(concept);
    return true;
  });
  const prerequisites = new Set(reentry.prerequisiteConceptIds);
  const first = samples.filter(({ candidate: { source } }) => source.projectId === reentry.projectId && prerequisites.has(source.conceptId));
  return [...first, ...samples.filter((entry) => !first.includes(entry))];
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

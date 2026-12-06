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
  /**
   * V09: on the days a return's distribution covers, the concepts (`projectId\0conceptId`) whose sample failed or was partial: their
   * targets come first in the queue. Absent for every other plan.
   */
  readonly priorityConcepts?: ReadonlySet<string>;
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

function calendarDay(now: Date, zone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const part = (type: 'year' | 'month' | 'day') => parts.find((entry) => entry.type === type)!.value;
  return `${part('year')}-${part('month')}-${part('day')}`;
}

/** The day and zone of the learner's latest plan, as `reviewPlanDay` reads them. */
export interface PublishedPlanDay {
  readonly planDay: string;
  readonly timeZone: string;
  /** The plan was dated in UTC only because the account had no zone yet (TZ, first access or a plan from before TZ). */
  readonly defaultZone?: boolean;
}

/**
 * The learner's calendar day of `now`, in their zone (the account's, TZ) or in UTC when they have none or the runtime does not know it.
 *
 * TZ, a change of zone: `published` is the day and zone of the learner's latest plan. That day stays the plan day as long as it is not
 * over in both zones, that is while it lies between the date of `now` in the plan's zone and the date of `now` in the learner's zone
 * (both included); the zone returned is then the plan's, so a change of zone neither recomputes nor duplicates the day's plan. Then the
 * day is the learner's date. Eastward (the new zone is ahead) the plan's day lasts until midnight in the old zone, when the new zone is
 * already on the next date; westward (the new zone is behind) it lasts until midnight in the new zone. So the plan day never repeats or
 * goes back to a date, and it skips one only between zones more than 24 hours apart. Without a change both zones agree and the rule is
 * the plain calendar day; a clock set back past the plan's day gets its own date, as before.
 *
 * A plan dated in UTC only because the account had no zone yet (`defaultZone`) is kept only while it is not behind the learner's date:
 * once the account's zone is known, a learner ahead of UTC gets their own date at once, a learner behind keeps the UTC day until their
 * midnight of that date (the plan never goes back a day, the guard of `ensureReviewPlan`).
 */
export function reviewPlanDay(now: Date, timeZone: string | null, published?: PublishedPlanDay | null): { readonly planDay: string; readonly timeZone: string } {
  const zone = timeZone !== null && isTimeZone(timeZone) ? timeZone : 'UTC';
  const planDay = calendarDay(now, zone);
  if (published) {
    const publishedZone = isTimeZone(published.timeZone) ? published.timeZone : 'UTC';
    const publishedZoneDay = calendarDay(now, publishedZone);
    const [first, last] = published.defaultZone ? [planDay, publishedZoneDay] : planDay <= publishedZoneDay ? [planDay, publishedZoneDay] : [publishedZoneDay, planDay];
    if (first <= published.planDay && published.planDay <= last) return { planDay: published.planDay, timeZone: publishedZone };
  }
  return { planDay, timeZone: zone };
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
  const queue = orderReviewQueue(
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
  // V09: the concepts a return's sample failed stay first for the next sessions, the rest keeps the queue's order.
  const priority = input.priorityConcepts;
  const isPriority = ({ candidate: { source } }: (typeof queue)[number]) => priority?.has(`${source.projectId}\u0000${source.conceptId}`) === true;
  const ordered = priority && priority.size > 0 ? [...queue.filter(isPriority), ...queue.filter((entry) => !isPriority(entry))] : queue;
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

const DAY_MILLISECONDS = 86_400_000;

/** The calendar day `days` after `planDay` (both `YYYY-MM-DD`). */
export function planDayAfter(planDay: string, days: number): string {
  return new Date(Date.parse(`${planDay}T00:00:00.000Z`) + days * DAY_MILLISECONDS).toISOString().slice(0, 10);
}

/** V09: a review of a concept a return sampled, left out of the return's day and placed on a day of the horizon or beyond it. */
export interface DistributedReview {
  readonly projectId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly conceptId: string;
  readonly estimatedDurationSeconds: number;
}

export interface ReentryDistributionDay {
  readonly planDay: string;
  readonly items: readonly DistributedReview[];
  readonly estimatedSeconds: number;
}

/** V09: where the residual reviews of a return's graded samples go: the days of the horizon, then the queue beyond it. */
export interface ReentryDistribution {
  readonly horizonDays: number;
  readonly days: readonly ReentryDistributionDay[];
  /** What the horizon's budgets cannot hold: it stays in the queue after the last day, with no outcome. */
  readonly deferred: readonly DistributedReview[];
  /** The concepts whose sample failed or was partial, first in the plans of the horizon. */
  readonly priorityConcepts: readonly { readonly projectId: string; readonly conceptId: string }[];
}

/** One target a return sampled, with the outcome of its trial once graded. */
export interface ReentrySampleOutcome {
  readonly projectId: string;
  readonly targetId: string;
  readonly conceptId: string;
  readonly outcome: 'pass' | 'fail' | 'partial' | null;
}

export interface DistributeReentryReviewsInput {
  readonly now: Date;
  /** The learner's zone; null or an unknown zone plans in UTC. */
  readonly timeZone: string | null;
  /** The days the residual reviews are spread over (`reentryHorizonDays`). */
  readonly horizonDays: number;
  /**
   * The first day of the horizon: the day after the outcome's, or the outcome's own day when an earlier distribution of the same return
   * already covers it (a late grade never takes a day's place or priority back). Absent means the day after `now`.
   */
  readonly firstDay?: string;
  /** The learner's single day budget: each day of the horizon holds it, less the ordinary reviews due on that day. */
  readonly budgetSeconds: number;
  readonly candidates: readonly ReviewPlanCandidate[];
  readonly samples: readonly ReentrySampleOutcome[];
}

/**
 * The ordinary reviews each day of the horizon already holds, estimated on the current deadlines: a plannable target that is not a
 * residual counts on the first day of the horizon it is due by (one already due or to verify on the first day).
 */
function ordinaryLoad(candidates: readonly ReviewPlanCandidate[], days: readonly string[], timeZone: string | null): Map<string, number> {
  const load = new Map(days.map((day) => [day, 0]));
  for (const candidate of candidates) {
    if (candidate.estimatedDurationSeconds === null || candidate.archived || candidate.hasActiveExercise || candidate.isBeingEvaluated) continue;
    if (candidate.dueAt === null && !candidate.needsVerification) continue;
    const dueDay = candidate.dueAt === null ? days[0]! : reviewPlanDay(new Date(candidate.dueAt), timeZone).planDay;
    const day = dueDay < days[0]! ? days[0]! : dueDay;
    if (load.has(day)) load.set(day, load.get(day)! + candidate.estimatedDurationSeconds);
  }
  return load;
}

/**
 * V09: once a return's sample is graded, the other reviews its concept needs are spread over the days of the horizon, in the queue's
 * order, each in the first day whose budget, less that day's ordinary reviews, still holds it; the excess stays in the queue beyond the
 * horizon. Only the plan moves: no memory, `dueAt` or evidence. A sample without an outcome distributes nothing, a sampled target is
 * never a residual (the failed one comes back through its own `Again`), and a residual no ready item serves takes no budget place.
 */
export function distributeReentryReviews(input: DistributeReentryReviewsInput): ReentryDistribution {
  if (!Number.isSafeInteger(input.horizonDays) || input.horizonDays < 1) throw new RangeError('The horizon must be a positive whole number of days.');
  if (!Number.isFinite(input.budgetSeconds) || input.budgetSeconds < 0) throw new RangeError('Budget seconds must be a finite non-negative number.');
  const conceptKey = (entry: { readonly projectId: string; readonly conceptId: string }) => `${entry.projectId}\u0000${entry.conceptId}`;
  const graded = new Set(input.samples.filter(({ outcome }) => outcome !== null).map(conceptKey));
  const sampled = new Set(input.samples.map(({ projectId, targetId }) => `${projectId}\u0000${targetId}`));
  const priorityConcepts = [...new Map(input.samples.filter(({ outcome }) => outcome === 'fail' || outcome === 'partial')
    .map(({ projectId, conceptId }) => [conceptKey({ projectId, conceptId }), { projectId, conceptId }])).values()];
  const residual = (candidate: ReviewPlanCandidate) => graded.has(conceptKey(candidate)) && !sampled.has(`${candidate.projectId}\u0000${candidate.targetId}`);
  const queue = composeReviewPlan({
    now: input.now, timeZone: input.timeZone, budgetSeconds: Number.MAX_SAFE_INTEGER, reservedSeconds: 0,
    candidates: input.candidates.filter(residual),
  }).items;
  const firstDay = input.firstDay ?? planDayAfter(reviewPlanDay(input.now, input.timeZone).planDay, 1);
  const days = Array.from({ length: input.horizonDays }, (_, index) => ({ planDay: planDayAfter(firstDay, index), items: [] as DistributedReview[], estimatedSeconds: 0 }));
  const load = ordinaryLoad(input.candidates.filter((candidate) => !residual(candidate)), days.map(({ planDay }) => planDay), input.timeZone);
  const deferred: DistributedReview[] = [];
  for (const { projectId, targetId, targetRevision, conceptId, estimatedDurationSeconds } of queue) {
    const review = { projectId, targetId, targetRevision, conceptId, estimatedDurationSeconds };
    const day = days.find((entry) => load.get(entry.planDay)! + entry.estimatedSeconds + estimatedDurationSeconds <= input.budgetSeconds);
    if (!day) {
      deferred.push(review);
      continue;
    }
    day.items.push(review);
    day.estimatedSeconds += estimatedDurationSeconds;
  }
  return { horizonDays: input.horizonDays, days, deferred, priorityConcepts };
}

/** How a return's distribution shapes the plan of one day; null after its last day, when the queue is ordinary again. */
export interface ReentryDistributionOnDay {
  /** The residual reviews (`projectId\0targetId`) placed after this day or beyond the horizon: no plan of this day offers them. */
  readonly held: ReadonlySet<string>;
  /** The day is one of the horizon's: its plan follows the distribution and its concepts in priority. */
  readonly withinHorizon: boolean;
  readonly priorityConcepts: ReadonlySet<string>;
}

/**
 * V09: a residual review is never offered before its day (a review its day could not hold stays offerable on the next ones), the excess
 * never within the horizon; from the first day of the horizon the concepts of a failed or partial sample come first.
 */
export function reentryDistributionOnDay(distribution: Pick<ReentryDistribution, 'days' | 'deferred' | 'priorityConcepts'>, planDay: string): ReentryDistributionOnDay | null {
  const first = distribution.days[0]?.planDay;
  const last = distribution.days.at(-1)?.planDay;
  if (first === undefined || last === undefined || planDay > last) return null;
  const key = ({ projectId, targetId }: DistributedReview) => `${projectId}\u0000${targetId}`;
  const withinHorizon = planDay >= first;
  return {
    held: new Set([...distribution.days.filter((day) => day.planDay > planDay).flatMap((day) => day.items.map(key)), ...distribution.deferred.map(key)]),
    withinHorizon,
    priorityConcepts: new Set(withinHorizon ? distribution.priorityConcepts.map(({ projectId, conceptId }) => `${projectId}\u0000${conceptId}`) : []),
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

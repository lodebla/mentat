/**
 * Return, adherence to the review plan and coverage of the real need (Iterazione spec,
 * «Ritorno» and «Review completate»). Three separate readings: an uncompleted review is
 * never a failed recall, and an FSRS deadline is never a plan.
 */

export const REVIEW_ADHERENCE_VERSION = 'review-adherence-v1';

const DAY_MS = 86_400_000;

export interface ReturnReading {
  /** At least one study session between the second and the seventh day after the first one. */
  readonly returnedInFirstWeek: 'yes' | 'no' | 'not_yet_observable' | 'no_sessions';
  /** Sessions per week, in 7-day blocks counted from the first session up to `now`. */
  readonly sessionsPerWeek: readonly number[];
}

export function measureReturn(sessionStarts: readonly Date[], now: Date): ReturnReading {
  const starts = sessionStarts.map((start) => start.getTime()).sort((left, right) => left - right);
  const first = starts[0];
  if (first === undefined) return { returnedInFirstWeek: 'no_sessions', sessionsPerWeek: [] };
  const returned = starts.some((start) => start - first >= DAY_MS && start - first < 7 * DAY_MS);
  const weeks = Math.floor(Math.max(now.getTime() - first, 0) / (7 * DAY_MS)) + 1;
  const sessionsPerWeek = Array.from({ length: weeks }, (_, week) => starts.filter((start) => Math.floor((start - first) / (7 * DAY_MS)) === week).length);
  return {
    returnedInFirstWeek: returned ? 'yes' : now.getTime() - first < 7 * DAY_MS ? 'not_yet_observable' : 'no',
    sessionsPerWeek,
  };
}

/** One day of the historical plan, as proposed that day: later replanning never rewrites it. */
export interface HistoricalPlanDay {
  readonly date: string;
  readonly proposedTargetIds: readonly string[];
  readonly completedTargetIds: readonly string[];
}

export type Rate =
  | { readonly status: 'measured'; readonly done: number; readonly total: number; readonly rate: number }
  | { readonly status: 'not_evaluable'; readonly done: 0; readonly total: 0 };

function rate(done: number, total: number): Rate {
  return total === 0 ? { status: 'not_evaluable', done: 0, total: 0 } : { status: 'measured', done, total, rate: done / total };
}

export interface AdherenceReading {
  /** Reviews done out of those proposed, over the historical daily plans. */
  readonly adherence: Rate;
  readonly days: ReadonlyArray<{ readonly date: string; readonly proposed: number; readonly completed: number; readonly notCompleted: number }>;
}

export function measurePlanAdherence(plan: readonly HistoricalPlanDay[]): AdherenceReading {
  const days = plan.map((day) => {
    const proposed = new Set(day.proposedTargetIds);
    const completed = new Set(day.completedTargetIds.filter((targetId) => proposed.has(targetId))).size;
    return { date: day.date, proposed: proposed.size, completed, notCompleted: proposed.size - completed };
  });
  return {
    adherence: rate(days.reduce((sum, day) => sum + day.completed, 0), days.reduce((sum, day) => sum + day.proposed, 0)),
    days,
  };
}

/** A target that needed a check in the period, whether or not any plan or screen showed it. */
export interface ReviewNeed {
  readonly targetId: string;
  readonly reason: 'due' | 'reconfirm';
  readonly neededAt: Date;
  /** When the target was actually verified after `neededAt`, if it was. */
  readonly verifiedAt?: Date;
}

export interface CoverageReading {
  readonly coverage: Rate;
  readonly byReason: Readonly<Record<ReviewNeed['reason'], Rate>>;
}

export function measureNeedCoverage(needs: readonly ReviewNeed[], period: { readonly from: Date; readonly to: Date }): CoverageReading {
  const inPeriod = needs.filter((need) => need.neededAt >= period.from && need.neededAt < period.to);
  const covered = (need: ReviewNeed) => need.verifiedAt !== undefined && need.verifiedAt >= need.neededAt && need.verifiedAt < period.to;
  const reading = (subset: readonly ReviewNeed[]) => rate(subset.filter(covered).length, subset.length);
  return {
    coverage: reading(inPeriod),
    byReason: {
      due: reading(inPeriod.filter((need) => need.reason === 'due')),
      reconfirm: reading(inPeriod.filter((need) => need.reason === 'reconfirm')),
    },
  };
}

export interface BudgetCandidate {
  readonly id: string;
  readonly estimatedDurationSeconds: number;
}

export interface BudgetPlan {
  readonly selectedIds: readonly string[];
  readonly excludedIds: readonly string[];
  readonly usedSeconds: number;
  readonly remainingSeconds: number;
}

export function planWithinBudget(
  candidates: readonly BudgetCandidate[],
  budgetSeconds: number,
): BudgetPlan {
  if (!Number.isFinite(budgetSeconds) || budgetSeconds < 0) {
    throw new RangeError('Budget seconds must be a finite non-negative number.');
  }

  const selectedIds: string[] = [];
  const excludedIds: string[] = [];
  let remainingSeconds = budgetSeconds;

  for (const candidate of candidates) {
    const duration = candidate.estimatedDurationSeconds;
    if (!Number.isFinite(duration) || duration < 0) {
      throw new RangeError(`Duration for candidate ${candidate.id} must be finite and non-negative.`);
    }

    if (duration <= remainingSeconds) {
      selectedIds.push(candidate.id);
      remainingSeconds -= duration;
    } else {
      excludedIds.push(candidate.id);
    }
  }

  return {
    selectedIds,
    excludedIds,
    usedSeconds: budgetSeconds - remainingSeconds,
    remainingSeconds,
  };
}

export interface ReviewQueueCandidate {
  readonly targetId: string;
  readonly estimatedDurationSeconds: number;
  readonly dueAt: string | null;
  readonly lastRecallAt: string | null;
  readonly needsVerification: boolean;
  readonly archived: boolean;
  readonly hasActiveExercise: boolean;
  readonly isBeingEvaluated: boolean;
}

export interface OrderedReviewCandidate<C extends ReviewQueueCandidate = ReviewQueueCandidate> extends BudgetCandidate {
  readonly candidate: C;
  readonly relativeLateness: number;
}

function timestampMilliseconds(value: string, name: string): number {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) {
    throw new RangeError(`${name} must be a valid timestamp.`);
  }
  return milliseconds;
}

/**
 * The review queue before any budget: the targets that need a review (due, or to reconfirm even without a due date), minus archived
 * targets and targets already engaged in an exercise or an evaluation; reconfirmations first, then the larger relative lateness
 * (lateness over the current interval), then `targetId`.
 */
export function orderReviewQueue<C extends ReviewQueueCandidate>(candidates: readonly C[], now: Date): OrderedReviewCandidate<C>[] {
  const nowMilliseconds = now.getTime();
  if (!Number.isFinite(nowMilliseconds)) {
    throw new RangeError('Review planning time must be a valid date.');
  }

  const eligible: OrderedReviewCandidate<C>[] = [];
  for (const candidate of candidates) {
    if (candidate.archived || candidate.hasActiveExercise || candidate.isBeingEvaluated) continue;
    if (candidate.dueAt === null) {
      if (candidate.needsVerification) {
        eligible.push({
          id: candidate.targetId,
          estimatedDurationSeconds: candidate.estimatedDurationSeconds,
          candidate,
          relativeLateness: 0,
        });
      }
      continue;
    }

    const dueAtMilliseconds = timestampMilliseconds(candidate.dueAt, 'dueAt');
    if (dueAtMilliseconds > nowMilliseconds && !candidate.needsVerification) continue;
    if (candidate.lastRecallAt === null) {
      throw new RangeError(`Target ${candidate.targetId} has a dueAt without lastRecallAt.`);
    }
    const lastRecallAtMilliseconds = timestampMilliseconds(candidate.lastRecallAt, 'lastRecallAt');
    const intervalMilliseconds = dueAtMilliseconds - lastRecallAtMilliseconds;
    if (intervalMilliseconds <= 0) {
      throw new RangeError(`Target ${candidate.targetId} has a non-positive review interval.`);
    }

    eligible.push({
      id: candidate.targetId,
      estimatedDurationSeconds: candidate.estimatedDurationSeconds,
      candidate,
      relativeLateness: Math.max(0, nowMilliseconds - dueAtMilliseconds) / intervalMilliseconds,
    });
  }

  eligible.sort((left, right) => {
    if (left.candidate.needsVerification !== right.candidate.needsVerification) {
      return left.candidate.needsVerification ? -1 : 1;
    }
    return (
      right.relativeLateness - left.relativeLateness ||
      (left.candidate.targetId < right.candidate.targetId
        ? -1
        : left.candidate.targetId > right.candidate.targetId
          ? 1
          : 0)
    );
  });
  return eligible;
}

export function planReviewQueue(
  candidates: readonly ReviewQueueCandidate[],
  now: Date,
  budgetSeconds: number,
): BudgetPlan {
  return planWithinBudget(orderReviewQueue(candidates, now), budgetSeconds);
}

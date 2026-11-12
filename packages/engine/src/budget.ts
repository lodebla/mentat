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

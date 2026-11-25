import { readLimits } from './limits';

const defaultReviewBudgetSeconds = 600;

/**
 * The review plan's instance values, read the same by the web and the worker. «Durata preferita delle review» before the learner
 * chooses one: 10 minutes, or the instance's `MENTAT_REVIEW_BUDGET_SECONDS`. The significant pause after which a plan is a return (V07)
 * is `significantPauseHours`, the one V06 measures the pause with; the days a return's residual reviews are spread over (V09) are
 * `reentryHorizonDays`.
 */
export function reviewPlanSettings(): { defaultBudgetSeconds: number; significantPauseHours: number; reentryHorizonDays: number } {
  const configured = Number(process.env.MENTAT_REVIEW_BUDGET_SECONDS);
  const limits = readLimits();
  return {
    defaultBudgetSeconds: Number.isInteger(configured) && configured > 0 ? configured : defaultReviewBudgetSeconds,
    significantPauseHours: limits.significantPauseHours,
    reentryHorizonDays: limits.reentryHorizonDays,
  };
}

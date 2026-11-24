import type { ReviewPlanSettings } from '@mentat/db';
import { readLimits } from '../../../../packages/instance/src/limits';

const defaultReviewBudgetSeconds = 600;

/**
 * «Durata preferita delle review» before the learner chooses one: 10 minutes, or the instance's `MENTAT_REVIEW_BUDGET_SECONDS`. The
 * significant pause after which a plan is a return (V07) is the instance's `significantPauseHours`, the one V06 measures the pause with.
 */
export function reviewPlanSettings(): ReviewPlanSettings {
  const configured = Number(process.env.MENTAT_REVIEW_BUDGET_SECONDS);
  return {
    defaultBudgetSeconds: Number.isInteger(configured) && configured > 0 ? configured : defaultReviewBudgetSeconds,
    significantPauseHours: readLimits().significantPauseHours,
  };
}

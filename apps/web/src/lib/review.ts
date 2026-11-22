import type { ReviewPlanSettings } from '@mentat/db';

const defaultReviewBudgetSeconds = 600;

/** «Durata preferita delle review» before the learner chooses one: 10 minutes, or the instance's `MENTAT_REVIEW_BUDGET_SECONDS`. */
export function reviewPlanSettings(): ReviewPlanSettings {
  const configured = Number(process.env.MENTAT_REVIEW_BUDGET_SECONDS);
  return { defaultBudgetSeconds: Number.isInteger(configured) && configured > 0 ? configured : defaultReviewBudgetSeconds };
}

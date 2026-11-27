import { ReserveReviewBudgetRequestSchema } from '@mentat/contract';
import { readReviewBudgetSeconds, reserveReviewBudget } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { reviewPlanSettings } from '../../../../../../../../packages/instance/src/review-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

function isCalendarDay(day: string): boolean {
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(day);
}

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ReserveReviewBudgetRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    if (!isCalendarDay(input.day)) return { kind: 'invalid_request', message: 'The day must be a calendar date (YYYY-MM-DD).' };
    return reserveReviewBudget(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      day: input.day,
      seconds: input.seconds,
      // The learner's one day budget: the duration they chose, or the instance default.
      budgetSeconds: await readReviewBudgetSeconds(state.database.pool, accountId, reviewPlanSettings()),
      now,
    });
  }, { clock: 'learner' });
}

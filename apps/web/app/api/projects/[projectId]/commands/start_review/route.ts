import { StartReviewRequestSchema } from '@mentat/contract';
import { startReview } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { reviewPlanSettings } from '../../../../../../../../packages/instance/src/review-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V03: starts (or reopens) today's review of the project from the plan version the learner saw. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, StartReviewRequestSchema, ({ runtime: state, accountId, projectId, input, now }) => startReview(state.database.pool, {
    accountId, projectId, commandId: input.commandId, expectedPlanVersion: input.expectedPlanVersion,
    ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}), now, settings: reviewPlanSettings(),
  }), { clock: 'learner' });
}

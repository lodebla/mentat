import { ContinueReviewRequestSchema } from '@mentat/contract';
import { continueReview } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { reviewPlanSettings } from '../../../../../../../../packages/instance/src/review-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V04: «Ripassa ancora», a voluntary continuation that passes the budget, started only by this explicit command. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, ContinueReviewRequestSchema, ({ runtime: state, accountId, projectId, input, now }) => continueReview(state.database.pool, {
    accountId, projectId, commandId: input.commandId, reviewSessionId: input.reviewSessionId,
    ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}), now, settings: reviewPlanSettings(),
  }), { clock: 'learner' });
}

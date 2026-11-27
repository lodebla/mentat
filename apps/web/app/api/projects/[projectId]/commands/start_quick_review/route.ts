import { StartQuickReviewRequestSchema } from '@mentat/contract';
import { startQuickReview } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { reviewPlanSettings } from '../../../../../../../../packages/instance/src/review-settings';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V04: the quick session of two minutes from the head of the queue, or the words that say there is none. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, StartQuickReviewRequestSchema, ({ runtime: state, accountId, projectId, input, now }) => startQuickReview(state.database.pool, {
    accountId, projectId, commandId: input.commandId, ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}), now, settings: reviewPlanSettings(),
  }), { clock: 'learner' });
}

import { NextReviewRequestSchema } from '@mentat/contract';
import { nextReview } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V03: «Prossimo ripasso» — the next planned item of the review, or its end. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, NextReviewRequestSchema, ({ runtime: state, accountId, projectId, input, now }) => nextReview(state.database.pool, {
    accountId, projectId, commandId: input.commandId, reviewId: input.reviewId, expectedVersion: input.expectedVersion, now,
  }), { clock: 'learner' });
}

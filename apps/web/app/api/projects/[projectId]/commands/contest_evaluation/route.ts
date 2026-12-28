import { ContestEvaluationRequestSchema } from '@mentat/contract';
import { contestEvaluation } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { scheduleContestationReplies } from '../../../../../../src/lib/contestation-reply';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ContestEvaluationRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await contestEvaluation(state.database.pool, {
      accountId, projectId, commandId: input.commandId, exerciseId: input.exerciseId, reason: input.reason, unrequestedCriterionIds: input.unrequestedCriterionIds, now,
    });
    if (outcome.kind === 'completed' && input.reason?.trim()) {
      scheduleContestationReplies(state, accountId, input.exerciseId);
    }
    return outcome;
  }, { clock: 'learner' });
}

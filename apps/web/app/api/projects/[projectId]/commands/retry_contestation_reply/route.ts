import { RetryContestationReplyRequestSchema } from '@mentat/contract';
import { retryContestationReply } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { scheduleContestationReplies } from '../../../../../../src/lib/contestation-reply';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, RetryContestationReplyRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await retryContestationReply(state.database.pool, {
      accountId, projectId, commandId: input.commandId, exerciseId: input.exerciseId, replyId: input.replyId, now,
    });
    if (outcome.kind === 'completed') {
      scheduleContestationReplies(state, accountId, input.exerciseId);
    }
    return outcome;
  }, { clock: 'learner' });
}

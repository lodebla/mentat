import { RetryTutorRequestSchema } from '@mentat/contract';
import { sendTutorMessage } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processTutorTurn } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, RetryTutorRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await sendTutorMessage(state.database.pool, { accountId, projectId, ...input, retry: true, now });
    if (outcome.kind === 'accepted' && typeof outcome.receipt.workId === 'string') void processTutorTurn(state, outcome.receipt.workId);
    return outcome;
  });
}

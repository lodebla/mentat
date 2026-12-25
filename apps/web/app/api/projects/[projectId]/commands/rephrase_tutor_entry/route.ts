import { RephraseTutorEntryRequestSchema } from '@mentat/contract';
import { sendTutorMessage } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processTutorTurn } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** ↻ «Riformula»: a learner message linked to the original entry, answered by a new explanation at the end of the conversation. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, RephraseTutorEntryRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const { commandId, sessionId, expectedActivationVersion, ...rephrase } = input;
    const outcome = await sendTutorMessage(state.database.pool, { accountId, projectId, commandId, sessionId, expectedActivationVersion, rephrase, now });
    if (outcome.kind === 'completed') {
      const refs = outcome.receipt.refs as Record<string, string>;
      if (refs.turnId) void processTutorTurn(state, refs.turnId);
    }
    return outcome;
  });
}

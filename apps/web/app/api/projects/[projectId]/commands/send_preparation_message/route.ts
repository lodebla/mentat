import { SendPreparationMessageRequestSchema } from '@mentat/contract';
import { sendTutorMessage } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processTutorTurn } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** TUTORPREP: the learner writes to the Tutor while the project is in preparation; the Tutor explains, the cards keep the commands. */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, SendPreparationMessageRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await sendTutorMessage(state.database.pool, { accountId, projectId, ...input, preparation: true, now });
    if (outcome.kind === 'completed') {
      const refs = outcome.receipt.refs as Record<string, string>;
      if (refs.turnId) void processTutorTurn(state, refs.turnId);
    }
    return outcome;
  });
}

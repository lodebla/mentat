import { StopTutorRequestSchema } from '@mentat/contract';
import { stopTutor } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processTutorTurn } from '../../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, StopTutorRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await stopTutor(state.database.pool, { accountId, projectId, ...input, now });
    if (outcome.kind === 'completed') {
      const refs = outcome.receipt.refs as Record<string, string>;
      if (refs.nextTurnId) void processTutorTurn(state, refs.nextTurnId);
    }
    return outcome;
  });
}

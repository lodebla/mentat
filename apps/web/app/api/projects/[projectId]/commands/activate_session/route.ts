import { ActivateSessionRequestSchema } from '@mentat/contract';
import { activateLearningSession } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { settleContinuity } from '../../../../../../../worker/src/context-summaries';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ActivateSessionRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await activateLearningSession(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      expectedActivationVersion: input.expectedActivationVersion,
      nodeId: input.nodeId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.newChat ? { newChat: true } : {}),
      ...(input.access ? { access: input.access } : {}),
      ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}),
      now,
    });
    // The continuity summary of the session just suspended is owed by a request the commit left behind; it is written here, outside any
    // transaction, and the change neither waits for it nor fails with it. If this process dies first, the Tutor that resumes writes it.
    const refs = outcome.kind === 'completed' ? outcome.receipt.refs : null;
    const suspendedSessionId = typeof refs === 'object' && refs !== null && 'previousSessionId' in refs && typeof refs.previousSessionId === 'string' ? refs.previousSessionId : undefined;
    if (suspendedSessionId) {
      const { signal } = state.backgroundWork;
      settleContinuity({ pool: state.database.pool, vault: state.vault, now: () => state.clock.now(), signal, accountId, projectId, sessionId: suspendedSessionId })
        .catch((error: unknown) => { if (!signal.aborted) console.error('Could not write the continuity summary:', error); });
    }
    return outcome;
  }, { clock: 'learner' });
}

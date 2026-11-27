import { EndSessionRequestSchema } from '@mentat/contract';
import { endLearningSession } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { settleContinuity } from '../../../../../../../worker/src/context-summaries';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * «Termina sessione» (T19). Like a node change, the continuity summary of the session left is written after the commit, never awaited;
 * it stops when the runtime closes (the request stays and the Tutor that resumes writes it).
 */
export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, EndSessionRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await endLearningSession(state.database.pool, { ...input, accountId, projectId, now });
    if (outcome.kind === 'completed') {
      const { signal } = state.backgroundWork;
      settleContinuity({ pool: state.database.pool, vault: state.vault, now: () => state.clock.now(), signal, accountId, projectId, sessionId: input.sessionId })
        .catch((error: unknown) => { if (!signal.aborted) console.error('Could not write the continuity summary:', error); });
    }
    return outcome;
  }, { clock: 'learner' });
}

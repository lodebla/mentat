import { AskExerciseClarificationRequestSchema } from '@mentat/contract';
import { askExerciseClarification } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';
import { processExerciseClarification } from '../../../../../../src/lib/exercise-clarification';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, AskExerciseClarificationRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) => {
    const outcome = await askExerciseClarification(state.database.pool, {
      accountId, projectId, commandId: input.commandId, exerciseId: input.exerciseId, question: input.question, draft: input.draft, now,
    });
    // Runs after the command committed; a replayed command resumes a round left pending.
    if ('clarificationId' in outcome && outcome.clarificationId) {
      void processExerciseClarification(state, outcome.clarificationId).catch((error: unknown) => console.error('Clarification failed:', error));
    }
    return outcome;
  }, { clock: 'learner' });
}

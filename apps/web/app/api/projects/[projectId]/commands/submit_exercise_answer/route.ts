import { SubmitExerciseAnswerRequestSchema } from '@mentat/contract';
import { submitExerciseAnswer } from '@mentat/db';
import { handleAssessmentCommand, validateAnswerForItem } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, SubmitExerciseAnswerRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    submitExerciseAnswer(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      exerciseId: input.exerciseId,
      answer: input.answer,
      confidence: input.confidence,
      validateAnswer: (item) => validateAnswerForItem(item, input.answer),
      now,
    }), { clock: 'learner' });
}

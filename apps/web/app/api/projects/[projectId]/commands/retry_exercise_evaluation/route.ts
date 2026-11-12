import { RetryExerciseEvaluationRequestSchema } from '@mentat/contract';
import { retryExerciseEvaluation } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, RetryExerciseEvaluationRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    retryExerciseEvaluation(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      exerciseId: input.exerciseId,
      now,
    }),
  );
}

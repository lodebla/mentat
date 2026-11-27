import { CloseExerciseDifficultyRequestSchema } from '@mentat/contract';
import { closeExerciseDifficulty } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, CloseExerciseDifficultyRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    closeExerciseDifficulty(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      exerciseId: input.exerciseId,
      choice: input.choice,
      now,
    }), { clock: 'learner' });
}

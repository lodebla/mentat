import { ActivateSessionRequestSchema } from '@mentat/contract';
import { activateLearningSession } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ActivateSessionRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    activateLearningSession(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      expectedActivationVersion: input.expectedActivationVersion,
      nodeId: input.nodeId,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.access ? { access: input.access } : {}),
      ...(input.dontKnowExerciseId ? { dontKnowExerciseId: input.dontKnowExerciseId } : {}),
      now,
    }),
  );
}

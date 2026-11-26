import { ContestEvaluationRequestSchema } from '@mentat/contract';
import { contestEvaluation } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  return handleAssessmentCommand(request, context, ContestEvaluationRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    contestEvaluation(state.database.pool, {
      accountId,
      projectId,
      commandId: input.commandId,
      exerciseId: input.exerciseId,
      reason: input.reason,
      now,
    }), { clock: 'learner' });
}

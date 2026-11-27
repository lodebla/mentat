import { StopPretestRequestSchema } from '@mentat/contract';
import { stopPretest } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, StopPretestRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    stopPretest(state.database.pool, { accountId, projectId, commandId: input.commandId, now }), { clock: 'learner' });
}

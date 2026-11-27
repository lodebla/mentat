import { ChoosePretestRequestSchema } from '@mentat/contract';
import { choosePretest } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, ChoosePretestRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    choosePretest(state.database.pool, { accountId, projectId, commandId: input.commandId, choice: input.choice, now }), { clock: 'learner' });
}

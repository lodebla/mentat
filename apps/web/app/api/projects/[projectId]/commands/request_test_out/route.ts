import { RequestTestOutRequestSchema } from '@mentat/contract';
import { requestTestOut } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, RequestTestOutRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    requestTestOut(state.database.pool, { accountId, projectId, commandId: input.commandId, conceptId: input.conceptId, ...(input.next ? { next: true } : {}), now }), { clock: 'learner' });
}

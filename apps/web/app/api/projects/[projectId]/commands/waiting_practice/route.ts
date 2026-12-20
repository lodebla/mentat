import { WaitingPracticeRequestSchema } from '@mentat/contract';
import { changeWaitingPractice } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, WaitingPracticeRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    changeWaitingPractice(state.database.pool, { accountId, projectId, ...input, now }), { clock: 'learner' });
}

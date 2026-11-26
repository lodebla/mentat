import { NextNodeRequestSchema } from '@mentat/contract';
import { requestNextNode } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, NextNodeRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    requestNextNode(state.database.pool, { ...input, accountId, projectId, now }), { clock: 'learner' });
}

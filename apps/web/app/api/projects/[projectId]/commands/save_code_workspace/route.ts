import { SaveCodeWorkspaceRequestSchema } from '@mentat/contract';
import { saveCodeWorkspace } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, SaveCodeWorkspaceRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) =>
    saveCodeWorkspace(state.database.pool, { accountId, projectId, ...input, now }), { clock: 'instance', maxBytes: 2_500_000 });
}

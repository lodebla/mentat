import { RecordArtifactInteractionRequestSchema } from '@mentat/contract';
import { recordArtifactInteraction } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, RecordArtifactInteractionRequestSchema, async ({ runtime: state, accountId, projectId, input, now }) =>
    recordArtifactInteraction(state.database.pool, { accountId, projectId, ...input, now }));
}

import { ChangeArtifactLibraryRequestSchema } from '@mentat/contract';
import { changeArtifactLibrary } from '@mentat/db';
import { handleAssessmentCommand } from '../../../../../../src/lib/assessment-commands';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  return handleAssessmentCommand(request, context, ChangeArtifactLibraryRequestSchema, ({ runtime: state, accountId, projectId, input, now }) =>
    changeArtifactLibrary(state.database.pool, { accountId, projectId, ...input, now }), { clock: 'learner' });
}

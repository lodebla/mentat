import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';
import { readProjectSnapshot } from '../../../../src/lib/projects';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  request: Request,
  context: { params: Promise<{ projectId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) {
    return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }

  const { projectId } = await context.params;
  const includeArchivedText = new URL(request.url).searchParams.get('includeArchived');
  if (includeArchivedText !== null && includeArchivedText !== 'true' && includeArchivedText !== 'false') {
    return errorResponse('invalid_request', 'includeArchived must be true or false.', 400);
  }
  const project = await readProjectSnapshot(
    runtimeState.database,
    session.accountId,
    projectId,
    includeArchivedText === 'true',
  );
  if (!project) {
    return errorResponse('not_found', 'Project not found.', 404);
  }

  return jsonResponse(project);
}

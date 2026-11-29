import { readTesterSelection } from '@mentat/db';
import { authenticatedSession } from '../../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** Why one challenge was chosen, as stored before its outcome: the tester view of the owner, enabled and on. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string; exerciseId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId, exerciseId } = await context.params;
  if (!uuidPattern.test(projectId) || !uuidPattern.test(exerciseId)) return errorResponse('not_found', 'Choice not found.', 404);
  const outcome = await readTesterSelection(runtimeState.database.pool, session.accountId, projectId, exerciseId);
  if (outcome.kind === 'forbidden') return errorResponse('forbidden', 'Turn the tester view on to read the reasons of a selection.', 403);
  if (outcome.kind === 'not_found') return errorResponse('not_found', 'Choice not found.', 404);
  return jsonResponse(outcome.view);
}

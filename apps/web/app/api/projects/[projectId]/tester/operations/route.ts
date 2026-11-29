import { readTesterOperations } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** I12: waits, jobs, cycles and invocations, turns, artifact checks and technical problems of a project. The view of the owner, enabled and on; metadata only. */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const outcome = await readTesterOperations(runtimeState.database.pool, { accountId: session.accountId, projectId, now: runtimeState.clock.now() });
  if (outcome.kind === 'forbidden') return errorResponse('forbidden', 'Turn the tester view on to read the operations diagnostics.', 403);
  if (outcome.kind === 'not_found') return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(outcome.view);
}

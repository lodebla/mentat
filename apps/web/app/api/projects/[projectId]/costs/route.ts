import { readProjectCosts } from '@mentat/db';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * What the learner's sessions consumed, per role, with the provenance of each call (I09): amounts communicated, catalogue estimates, equivalent consumption of a
 * subscription, and the calls without a known cost counted apart. Only the owner reads it, never another account (administrators included).
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const costs = await readProjectCosts(state.database.pool, { accountId: session.accountId, projectId });
  if (!costs) return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(costs);
}

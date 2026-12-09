import { readRoadmapProgress } from '@mentat/db';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * How far the roadmap generation in progress has come (when it started, the drafts the checks refused, the repository reads): the
 * learner who waits is told what is happening. Only the owner reads it; it carries no part of the roadmap.
 */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const progress = await readRoadmapProgress(state.database.pool, { accountId: session.accountId, projectId, now: state.clock.now() });
  if (!progress) return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(progress);
}

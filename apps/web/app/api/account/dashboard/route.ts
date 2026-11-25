import { readPersonalDashboard } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/**
 * I11: the learner's own dashboard (Esperienza, Reviewer, Affidabilità, Prestazioni e costi), over all of the account's projects or the one in `projectId`.
 * Another account's project, for anyone (the administrator too), is not found. No Elo and no reserved diagnostics; reading it records nothing.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const projectId = new URL(request.url).searchParams.get('projectId');
  if (projectId !== null && !uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  const outcome = await readPersonalDashboard(state.database.pool, { accountId: session.accountId, ...(projectId === null ? {} : { projectId }) });
  if (outcome.kind === 'not_found') return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(outcome.view);
}

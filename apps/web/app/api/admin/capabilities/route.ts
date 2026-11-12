import { instanceCapabilities } from '../../../../../../packages/instance/src/capabilities';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || state.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  return jsonResponse(instanceCapabilities());
}

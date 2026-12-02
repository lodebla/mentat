import { modelCatalog } from '@mentat/llm';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** The models the admin model picker offers per provider and access mode, from the pi-ai catalogs of this build. */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }
  return jsonResponse(modelCatalog());
}

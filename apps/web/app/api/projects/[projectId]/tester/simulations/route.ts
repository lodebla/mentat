import { cancelProviderSimulations, listArmedProviderSimulations } from '@mentat/db';
import { authenticatedSession } from '../../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../../src/lib/http';
import { getRuntime } from '../../../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

/** I21: the QA simulations the account armed in the project and still waiting (each with «armata fino alle …»). */
export async function GET(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  return jsonResponse(await listArmedProviderSimulations(state.database.pool, { accountId: session.accountId, projectId, now: state.clock.now() }));
}

/** I21: cancels the simulations the account armed in the project; nothing armed is not an error. */
export async function DELETE(request: Request, context: { params: Promise<{ projectId: string }> }): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { projectId } = await context.params;
  if (!uuidPattern.test(projectId)) return errorResponse('not_found', 'Project not found.', 404);
  await cancelProviderSimulations(state.database.pool, { accountId: session.accountId, projectId, now: state.clock.now() });
  return jsonResponse(await listArmedProviderSimulations(state.database.pool, { accountId: session.accountId, projectId, now: state.clock.now() }));
}

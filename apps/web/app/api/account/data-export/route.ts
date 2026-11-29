import { readDataExportView } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** F22: the account's latest export (status, progress, deadline, link while downloadable), or null. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  return jsonResponse(await readDataExportView(state.database.pool, session.accountId, state.clock.now()));
}

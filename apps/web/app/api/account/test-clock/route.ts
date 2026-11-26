import { readTestClock } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I23: the test clock of the calling test account (offset in days and the time of its learning); a real account has none. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const clock = await readTestClock(state.database.pool, session.accountId, state.clock.now());
  if (!clock) return errorResponse('not_found', 'Only a test account has a test clock.', 404);
  return jsonResponse(clock);
}

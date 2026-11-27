import { readTestSpend } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I23: what the instance recorded as spent for the calling test account's learning (the nightly run's cap reads it); a real account has none. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const spend = await readTestSpend(state.database.pool, session.accountId);
  if (!spend) return errorResponse('not_found', 'Only a test account has a spend reading.', 404);
  return jsonResponse(spend);
}

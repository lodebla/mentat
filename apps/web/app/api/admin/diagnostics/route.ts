import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { reminderDiagnostics } from '../../../../src/lib/reminders';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V06 Diagnostica: whether the optional reminder services work, without any learner's data. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin) return errorResponse('forbidden', 'Administrator access is required.', 403);
  return jsonResponse({ reminders: await reminderDiagnostics(state.auth, state.database.pool, state.clock.now()) });
}

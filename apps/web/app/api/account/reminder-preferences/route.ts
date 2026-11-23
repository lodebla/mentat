import { readReminderPreferences } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { reminderLimits, reminderServices } from '../../../../src/lib/reminders';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V06: the optional review reminder of the learner, the channels offered now and the state of its deliveries. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  return jsonResponse(await readReminderPreferences(state.database.pool, {
    accountId: session.accountId, services: reminderServices(state.auth), limits: reminderLimits(),
  }));
}

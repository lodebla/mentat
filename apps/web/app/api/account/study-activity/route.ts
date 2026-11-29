import { classifyPause } from '@mentat/engine';
import { readLastStudyActivity } from '@mentat/db';
import { readLimits } from '../../../../../../packages/instance/src/limits';
import { learnerNow } from '../../../../src/lib/account-clock';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * V06: the learner's last effective study activity, read from the project logs, and the pause measured from it in UTC. Reading it is
 * an access, never study: it records nothing.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const thresholdHours = readLimits().significantPauseHours;
  const lastStudyActivity = await readLastStudyActivity(state.database.pool, session.accountId);
  return jsonResponse({
    lastStudyActivity,
    pause: { state: classifyPause(lastStudyActivity?.occurredAt ?? null, await learnerNow(state, session.accountId), thresholdHours), thresholdHours },
  });
}

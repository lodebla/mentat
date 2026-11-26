import { ensureReviewPlan, readReviewPlanView } from '@mentat/db';
import { learnerNow } from '../../../src/lib/account-clock';
import { authenticatedSession } from '../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../src/lib/http';
import { reviewPlanSettings } from '../../../../../packages/instance/src/review-settings';
import { getRuntime } from '../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * V03: the learner's plan for today, one budget for every project. Reading it brings it up to date with the current facts (a new version
 * only when the proposals, the budget or the day change); it moves no due date, memory or progress.
 */
export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const pool = runtimeState.database.pool;
  const now = await learnerNow(runtimeState, session.accountId);
  await ensureReviewPlan(pool, { accountId: session.accountId, now, settings: reviewPlanSettings() });
  return jsonResponse(await readReviewPlanView(pool, session.accountId, now));
}

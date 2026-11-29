import { Value } from '@sinclair/typebox/value';
import { SetReviewDurationRequestSchema } from '@mentat/contract';
import { setReviewDuration } from '@mentat/db';
import { learnerNow } from '../../../../src/lib/account-clock';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { reviewPlanSettings } from '../../../../../../packages/instance/src/review-settings';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V03: «Durata preferita delle review», a command of the learner applied once per commandId; the day's plan follows it at once. */
export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SetReviewDurationRequestSchema, body)) return errorResponse('invalid_request', 'The duration must be a whole number of minutes between 1 and 240.', 400);
  const outcome = await setReviewDuration(runtimeState.database.pool, {
    accountId: session.accountId, commandId: body.commandId, minutes: body.minutes, now: await learnerNow(runtimeState, session.accountId), settings: reviewPlanSettings(),
  });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

import { Value } from '@sinclair/typebox/value';
import { AdvanceTestClockRequestSchema, TEST_CLOCK_MAX_OFFSET_DAYS } from '@mentat/contract';
import { advanceTestClock } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * I23: advances the test clock of the calling account by whole days. Only on a test account, its owner, with the tester view enabled and
 * on: anything else is refused here, whatever the interface shows. The offset moves the time of this account's learning only; the
 * instance clock and every other account's stay where they are.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(AdvanceTestClockRequestSchema, body)) return errorResponse('invalid_request', 'Send a UUIDv7 commandId and a whole number of days (1–400).', 400);
  const outcome = await advanceTestClock(state.database.pool, { accountId: session.accountId, request: body, now: state.clock.now() });
  switch (outcome.kind) {
    case 'advanced':
      return jsonResponse(outcome.receipt);
    case 'not_allowed':
      return errorResponse('simulation_not_allowed', 'The test clock exists only on a test account, with the tester view enabled and on.', 403);
    case 'offset_limit':
      return errorResponse('test_clock_limit', `The test clock cannot run more than ${TEST_CLOCK_MAX_OFFSET_DAYS} days ahead.`, 409);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
  }
}

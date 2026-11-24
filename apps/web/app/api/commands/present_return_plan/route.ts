import { Value } from '@sinclair/typebox/value';
import { PresentReturnPlanRequestSchema } from '@mentat/contract';
import { presentReturnPlan } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V10: the «se… allora» box is on screen; its one presentation is recorded, so the question is not asked again anywhere. */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(PresentReturnPlanRequestSchema, body)) return errorResponse('invalid_request', 'Send a commandId (UUIDv7).', 400);
  const outcome = await presentReturnPlan(state.database.pool, { accountId: session.accountId, commandId: body.commandId, now: state.clock.now() });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

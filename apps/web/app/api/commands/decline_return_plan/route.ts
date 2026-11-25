import { Value } from '@sinclair/typebox/value';
import { DeclineReturnPlanRequestSchema } from '@mentat/contract';
import { declineReturnPlan } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V10 «Non ora»: no plan, and the «se… allora» question does not come back in any project or browser; once per commandId. */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(DeclineReturnPlanRequestSchema, body)) return errorResponse('invalid_request', 'Send a commandId (UUIDv7).', 400);
  const outcome = await declineReturnPlan(state.database.pool, { accountId: session.accountId, commandId: body.commandId, now: state.clock.now() });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'already_decided':
      return jsonResponse({
        error: 'conflict',
        message: outcome.decision === 'saved' ? 'A plan is already saved: change it from «Oggi» or the settings.' : 'The question was already answered with «Non ora».',
        conflictType: 'return_plan_already_decided',
        decision: outcome.decision,
      }, 409);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

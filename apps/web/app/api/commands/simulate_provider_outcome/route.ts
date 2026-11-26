import { Value } from '@sinclair/typebox/value';
import { SimulateProviderOutcomeRequestSchema } from '@mentat/contract';
import { armProviderSimulation } from '@mentat/db';
import { readLimits } from '../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * I21: a QA simulation of a provider outcome (fault, timeout, quota) for the next invocation of the Tutor, or the next evaluation cycle of
 * the Reviewer, in one project of the account. Only on a test account, its owner, with the tester view enabled and on: anything else is
 * refused here, whatever the interface shows. 202 with the receipt stating the scope.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SimulateProviderOutcomeRequestSchema, body)) {
    return errorResponse('invalid_request', 'Send a UUIDv7 commandId, the projectId, the role (tutor or reviewer) and the outcome to simulate.', 400);
  }
  const outcome = await armProviderSimulation(state.database.pool, { accountId: session.accountId, request: body, now: state.clock.now(), ttlMs: readLimits().providerSimulationMinutes * 60_000 });
  switch (outcome.kind) {
    case 'accepted':
      return jsonResponse(outcome.receipt, 202);
    case 'not_allowed':
      return errorResponse('simulation_not_allowed', 'Simulations exist only on a test account, with the tester view enabled and on.', 403);
    case 'not_found':
      return errorResponse('not_found', 'Project not found.', 404);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
  }
}

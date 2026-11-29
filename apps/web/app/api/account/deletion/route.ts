import type { AccountDeletionStatus } from '@mentat/contract';
import { readLimits } from '../../../../../../packages/instance/src/limits';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F23: the section «Cancella l'account». A session exists only while no deletion is pending (a request revokes them and blocks the login),
 * so this reads `none` with the export proposed first; a pending request is told by the login and cancelled without a session.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const status: AccountDeletionStatus = {
    status: 'none', exportProposal: { command: 'request_data_export' }, graceDays: readLimits().accountDeletionGraceDays,
  };
  return jsonResponse(status);
}

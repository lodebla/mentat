import type { AdminTelemetryDeletion } from '@mentat/contract';
import { listTelemetryDeletionRequests } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F23: the state of the removal requests sent to the telemetry collector (I16), for the self-hosted administrator, also after the account
 * that caused one was deleted. Identifier, origin, date and states only: no account, pseudonym or copy.
 */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || state.auth.deploymentMode !== 'self-hosted') return errorResponse('forbidden', 'Administrator access is required.', 403);
  const requests: AdminTelemetryDeletion[] = await listTelemetryDeletionRequests(state.database.pool);
  return jsonResponse(requests);
}

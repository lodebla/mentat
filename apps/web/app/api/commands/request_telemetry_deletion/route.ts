import { Value } from '@sinclair/typebox/value';
import { RequestTelemetryDeletionRequestSchema } from '@mentat/contract';
import { requestTelemetryDeletion } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * I16 «Chiedi la cancellazione» from «Dati inviati»: recorded once per commandId in Fondamenta's deletion register; the worker removes the
 * local telemetry copies (never the originals of the product) and asks the collector, by pseudonymous identifiers only.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(RequestTelemetryDeletionRequestSchema, body)) {
    return errorResponse('invalid_request', 'Send the commandId of the request as a UUID.', 400);
  }
  const receipt = await requestTelemetryDeletion(state.database.pool, { accountId: session.accountId, commandId: body.commandId, now: state.clock.now() });
  return jsonResponse({ status: 'accepted', requestId: receipt.requestId, cursor: receipt.cursor }, 202);
}

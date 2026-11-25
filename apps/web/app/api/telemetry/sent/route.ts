import { readTelemetrySent } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** I16 «Dati inviati»: the telemetry copies of the account only, by pseudonymous identifiers, never their text. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  return jsonResponse(await readTelemetrySent(state.database.pool, session.accountId, state.clock.now()));
}

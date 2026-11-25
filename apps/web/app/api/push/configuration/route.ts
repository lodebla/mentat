import { pushConfiguration } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V08: whether this instance delivers push reminders, and the public VAPID key a browser subscribes with. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const configuration = pushConfiguration();
  return jsonResponse({ available: configuration !== null, publicKey: configuration?.publicKey ?? null });
}

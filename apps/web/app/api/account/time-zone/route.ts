import { Value } from '@sinclair/typebox/value';
import { SetAccountTimeZoneRequestSchema } from '@mentat/contract';
import { readAccountTimeZone, setAccountTimeZone } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** TZ: the account's IANA time zone, the one of the review plan day and of the reminders; null until it is set. */
export async function GET(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  return jsonResponse({ timeZone: await readAccountTimeZone(state.database.pool, session.accountId) });
}

/**
 * TZ: the learner's choice from the profile, or with `onlyIfUnset` the browser's zone sent once at first access (kept only while the
 * account has none). The day's plan stays as it is; the new zone counts from the next day.
 */
export async function PUT(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SetAccountTimeZoneRequestSchema, body)) return errorResponse('invalid_request', 'Send timeZone as an IANA name such as Europe/Rome.', 400);
  const outcome = await setAccountTimeZone(state.database.pool, { accountId: session.accountId, timeZone: body.timeZone, onlyIfUnset: body.onlyIfUnset === true });
  switch (outcome.kind) {
    case 'applied':
      return jsonResponse({ timeZone: outcome.timeZone });
    case 'invalid_request':
      return errorResponse('invalid_request', outcome.message, 400);
    case 'not_found':
      return errorResponse('not_found', 'Account not found.', 404);
  }
}

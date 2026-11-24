import { Value } from '@sinclair/typebox/value';
import { SetReminderPreferencesRequestSchema } from '@mentat/contract';
import { setReminderPreferences } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { reminderServices } from '../../../../src/lib/reminders';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V06: explicit opt-in, hour, single channel and time zone of the review reminder, applied once per commandId. */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SetReminderPreferencesRequestSchema, body)) {
    return errorResponse('invalid_request', 'Send enabled, one channel (email or push) or null, the hour as HH:MM or null, and optionally an IANA time zone.', 400);
  }
  const outcome = await setReminderPreferences(state.database.pool, {
    accountId: session.accountId, commandId: body.commandId, enabled: body.enabled, channel: body.channel, localTime: body.localTime,
    ...(body.timeZone === undefined ? {} : { timeZone: body.timeZone }), services: reminderServices(state.auth), now: state.clock.now(),
  });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'channel_unavailable':
      return errorResponse('channel_unavailable', outcome.channel === 'email'
        ? 'Email reminders are not available: the instance has no email service or the address is not verified.'
        : 'Push reminders are not available on this instance.', 409);
    case 'invalid_request':
      return errorResponse('invalid_request', outcome.message, 400);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

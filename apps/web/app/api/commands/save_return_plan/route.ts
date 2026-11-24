import { Value } from '@sinclair/typebox/value';
import { SaveReturnPlanRequestSchema } from '@mentat/contract';
import { saveReturnPlan } from '@mentat/db';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { reminderServices } from '../../../../src/lib/reminders';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * V10 «Salva»: the learner's «se… allora» plan and, with «Ricordamelo alle», the reminder on one available channel, all or nothing, once
 * per commandId. The same command edits the plan from «Oggi» and from the settings. No response or log ever carries the text back.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SaveReturnPlanRequestSchema, body)) {
    return errorResponse('invalid_request', 'Send the plan as text of 1 to 200 characters and, optionally, the reminder: enabled, one channel or null, the hour as HH:MM or null and an IANA time zone.', 400);
  }
  const outcome = await saveReturnPlan(state.database.pool, {
    accountId: session.accountId, commandId: body.commandId, text: body.text, ...(body.reminder === undefined ? {} : { reminder: body.reminder }),
    services: reminderServices(state.auth), now: state.clock.now(),
  });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'channel_unavailable':
      return errorResponse('channel_unavailable', outcome.channel === 'email'
        ? 'Email reminders are not available: the instance has no email service or the address is not verified. Nothing was saved.'
        : 'Push reminders are not available for this account. Nothing was saved.', 409);
    case 'invalid_request':
      return errorResponse('invalid_request', outcome.message, 400);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

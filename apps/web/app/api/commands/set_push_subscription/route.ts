import { Value } from '@sinclair/typebox/value';
import { SetPushSubscriptionRequestSchema } from '@mentat/contract';
import { pushConfiguration, setPushSubscription } from '@mentat/db';
import { approvePushEndpoint, testEgressBoundary } from '@mentat/egress';
import { authenticatedSession } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** V08: the browser permission and the learner's own push subscription (or its removal), applied once per commandId. */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(SetPushSubscriptionRequestSchema, body)) {
    return errorResponse('invalid_request', 'Send the browser permission (default, granted or denied) and its push subscription, or null.', 400);
  }
  const configuration = pushConfiguration();
  const subscription = body.subscription ? { endpoint: body.subscription.endpoint, keys: { p256dh: body.subscription.keys.p256dh, auth: body.subscription.keys.auth } } : null;
  const outcome = await setPushSubscription(state.database.pool, {
    accountId: session.accountId, commandId: body.commandId, permission: body.permission, subscription,
    pushAvailable: configuration !== null,
    // The same egress checks the worker applies before every delivery: https, port 443, public addresses only.
    endpointAllowed: subscription !== null && configuration !== null
      && await approvePushEndpoint(subscription.endpoint, configuration.endpointOrigins, { ...testEgressBoundary(), signal: AbortSignal.timeout(10_000) }),
    now: state.clock.now(),
  });
  switch (outcome.kind) {
    case 'completed':
      return jsonResponse(outcome.receipt);
    case 'push_unavailable':
      return errorResponse('push_unavailable', 'Push notifications are not configured on this instance.', 409);
    case 'invalid_request':
      return errorResponse('invalid_request', outcome.message, 400);
    case 'command_id_reused':
      return errorResponse('command_id_reused', 'This commandId was already used with a different payload.', 409);
    case 'account_blocked':
      return errorResponse(outcome.error, outcome.error === 'account_deactivated' ? 'This account is disabled.' : 'Choose a new password before creating work.', 403);
  }
}

import { Value } from '@sinclair/typebox/value';
import { RequestAccountDeletionSchema, type AccountDeletionReceipt } from '@mentat/contract';
import { requestAccountDeletion } from '@mentat/db';
import { readLimits } from '../../../../../../packages/instance/src/limits';
import { authenticatedSession, consumeAccountDeletionPasswordAttempt, verifyPassword } from '../../../../src/lib/auth';
import { logAuthenticationEmailFailure, sendAccountDeletionEmail } from '../../../../src/lib/email';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F23 «Cancella l'account»: the learner's request, with the password and the confirmation. 202 with the receipt; from its commit the
 * account is blocked (sessions revoked, commands, works and streams refused) and only the cancellation is left, until `deleteAfter`.
 * `immediate` («Cancella subito») has no grace period: the worker removes the account at once.
 */
export async function POST(request: Request): Promise<Response> {
  const state = await getRuntime();
  const session = await authenticatedSession(state, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const body: unknown = await readJson(request);
  if (!Value.Check(RequestAccountDeletionSchema, body)) {
    return errorResponse('invalid_request', 'Send a UUIDv7 commandId, the password and confirm: true.', 400);
  }
  const limits = readLimits();
  if (await consumeAccountDeletionPasswordAttempt(state, session.accountId, limits.accountDeletionPasswordAttempts)) {
    return errorResponse('rate_limited', 'Too many attempts. Try again later.', 429);
  }
  const account = (await state.database.pool.query<{ password_hash: string }>('SELECT password_hash FROM accounts WHERE id = $1', [session.accountId])).rows[0];
  if (!account || !await verifyPassword(account.password_hash, body.password)) {
    return errorResponse('incorrect_password', 'The password is incorrect.', 403);
  }
  const outcome = await requestAccountDeletion(state.database.pool, {
    accountId: session.accountId, requestedBy: 'learner', commandId: body.commandId, immediate: body.immediate === true,
    graceDays: limits.accountDeletionGraceDays, now: state.clock.now(),
  });
  switch (outcome.kind) {
    case 'accepted': {
      const receipt: AccountDeletionReceipt = {
        status: 'accepted', requestId: outcome.requestId, deleteAfter: outcome.deleteAfter?.toISOString() ?? null, cancelCode: outcome.cancelCode,
      };
      // The code is also sent by email when the instance has SMTP; the receipt shows it in any case.
      if (outcome.cancelCode && outcome.deleteAfter && state.auth.emailEnabled) {
        await sendAccountDeletionEmail({ to: session.email, cancelCode: outcome.cancelCode, deleteAfter: outcome.deleteAfter })
          .catch(logAuthenticationEmailFailure);
      }
      return jsonResponse(receipt, 202);
    }
    case 'already_requested':
      return errorResponse('account_closing', 'The deletion of this account was already requested.', 409);
    case 'not_found':
      return errorResponse('unauthorized', 'Sign in to continue.', 401);
  }
}

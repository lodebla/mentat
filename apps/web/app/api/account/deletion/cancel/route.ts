import { Value } from '@sinclair/typebox/value';
import { CancelAccountDeletionSchema } from '@mentat/contract';
import { cancelAccountDeletion } from '@mentat/db';
import { readLimits } from '../../../../../../../packages/instance/src/limits';
import { consumeAccountDeletionCancelAttempt, requestClientAddress, verifyPassword } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';
import { releaseHeldTutorTurns } from '../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F23 «Annulla la cancellazione»: the only action left to an account with a pending deletion, without a session (the request revoked them),
 * with the credentials of the account, under limits of its own (per identifier and client, then per identifier: never the login's, which
 * whoever knows the email could use up until the deletion is no longer cancellable). Only for the learner's own request: one of the administrator is
 * cancelled by the administrator (403). After the end of the grace period the deletion can no longer be cancelled (409).
 * The answers the Tutor prepared meanwhile are then released, each after the checks of its commit.
 */
export async function POST(request: Request): Promise<Response> {
  const body: unknown = await readJson(request);
  if (!Value.Check(CancelAccountDeletionSchema, body)) return errorResponse('invalid_request', 'Enter an email or username and password.', 400);
  const state = await getRuntime();
  const limits = readLimits();
  if (await consumeAccountDeletionCancelAttempt(state, body.identifier, requestClientAddress(request), {
    perClient: limits.accountDeletionCancelAttemptsPerClient, perIdentifier: limits.accountDeletionCancelAttemptsPerIdentifier,
  })) return errorResponse('rate_limited', 'Too many attempts. Try again later.', 429);
  const identifier = body.identifier.trim().toLowerCase();
  const account = (await state.database.pool.query<{ id: string; password_hash: string }>(
    `SELECT id, password_hash FROM accounts WHERE lower(email) = $1 OR ($2::boolean AND lower(username) = $1)
     ORDER BY CASE WHEN lower(email) = $1 THEN 0 ELSE 1 END LIMIT 1`,
    [identifier, state.auth.usernameLoginEnabled],
  )).rows[0];
  if (!account || !await verifyPassword(account.password_hash, body.password)) {
    return errorResponse('invalid_credentials', 'Email or password is incorrect.', 401);
  }
  const outcome = await cancelAccountDeletion(state.database.pool, { accountId: account.id, by: 'learner', now: state.clock.now() });
  switch (outcome.kind) {
    case 'cancelled':
      void releaseHeldTutorTurns(state, account.id).catch((error: unknown) => {
        console.error('Held Tutor answers could not be released:', error instanceof Error ? error.message : 'unknown');
      });
      return jsonResponse({ status: 'cancelled' });
    case 'forbidden':
      return errorResponse('forbidden', 'The administrator requested this deletion: only the administrator can cancel it.', 403);
    case 'due':
      return errorResponse('deletion_due', 'The period to cancel this deletion is over.', 409);
    case 'not_found':
      return errorResponse('not_found', 'No deletion of this account is pending.', 404);
  }
}

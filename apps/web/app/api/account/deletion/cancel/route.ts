import { Value } from '@sinclair/typebox/value';
import { CancelAccountDeletionSchema } from '@mentat/contract';
import { cancelAccountDeletion, readAccountDeletion } from '@mentat/db';
import { consumeLoginAttempt, verifyPassword, verifyPasswordWithoutAccount } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';
import { releaseHeldTutorTurns } from '../../../../../src/lib/tutor-conversation';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * F23 «Annulla la cancellazione»: the only action left to an account with a pending deletion, without a session (the request revoked them).
 * Only for the learner's own request (one of the administrator is cancelled by the administrator), only before `deleteAfter` (409).
 *
 * - With the one-time code of the receipt: no attempt limit (128 random bits cannot be guessed), so whoever knows the email cannot make the
 *   deletion irreversible by using up a limit. A wrong or used code, or an account without such a request, is 401.
 * - With the password, as a fallback: under the login's own limit (5 per identifier, shared), and the same 401, after one password hash
 *   verification in every case, for a missing account, an account without a pending request of its own and a wrong password: neither the
 *   password nor the existence of an account can be learnt here.
 *
 * The answers the Tutor prepared meanwhile are then released, each after the checks of its commit.
 */
export async function POST(request: Request): Promise<Response> {
  const body: unknown = await readJson(request);
  if (!Value.Check(CancelAccountDeletionSchema, body)) {
    return errorResponse('invalid_request', 'Enter an email or username with the cancellation code or the password.', 400);
  }
  const state = await getRuntime();
  const refused = () => errorResponse('invalid_credentials', 'The cancellation code or the credentials are incorrect.', 401);
  if ('password' in body && await consumeLoginAttempt(state, body.identifier)) {
    return errorResponse('rate_limited', 'Too many attempts. Try again later.', 429);
  }
  const identifier = body.identifier.trim().toLowerCase();
  const account = (await state.database.pool.query<{ id: string; password_hash: string }>(
    `SELECT id, password_hash FROM accounts WHERE lower(email) = $1 OR ($2::boolean AND lower(username) = $1)
     ORDER BY CASE WHEN lower(email) = $1 THEN 0 ELSE 1 END LIMIT 1`,
    [identifier, state.auth.usernameLoginEnabled],
  )).rows[0];
  if ('password' in body) {
    const pending = account ? await readAccountDeletion(state.database.pool, account.id) : null;
    const holder = account && pending?.requestedBy === 'learner' ? account : null;
    if (!holder) {
      await verifyPasswordWithoutAccount(body.password);
      return refused();
    }
    if (!await verifyPassword(holder.password_hash, body.password)) return refused();
  }
  if (!account) return refused();
  const outcome = await cancelAccountDeletion(state.database.pool, {
    accountId: account.id, by: 'learner', now: state.clock.now(), ...('cancelCode' in body ? { cancelCode: body.cancelCode } : {}),
  });
  switch (outcome.kind) {
    case 'cancelled':
      void releaseHeldTutorTurns(state, account.id).catch((error: unknown) => {
        console.error('Held Tutor answers could not be released:', error instanceof Error ? error.message : 'unknown');
      });
      return jsonResponse({ status: 'cancelled' });
    case 'due':
      return errorResponse('deletion_due', 'The period to cancel this deletion is over.', 409);
    case 'not_found':
    case 'forbidden':
    case 'wrong_code':
      return refused();
  }
}

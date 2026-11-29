import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { LoginRequestSchema, type AccountClosingLoginError } from '@mentat/contract';
import { readAccountDeletion } from '@mentat/db';
import { isMinorBirthYear } from '@mentat/engine';
import { clearLoginAttempts, consumeLoginAttempt, createSession, verifyPassword } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const input: unknown = await readJson(request);
  if (!Value.Check(LoginRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter an email or username and password.', 400);
  }

  const runtimeState = await getRuntime();
  if (await consumeLoginAttempt(runtimeState, input.identifier)) {
    return errorResponse('rate_limited', 'Too many sign-in attempts. Try again later.', 429);
  }

  const identifier = input.identifier.trim().toLowerCase();
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const now = runtimeState.clock.now();
    const result = await client.query<{
      id: string;
      email: string;
      username: string | null;
      password_hash: string;
      is_admin: boolean;
      email_verified_at: Date | null;
      birth_year: number | null;
      is_test: boolean;
      password_change_required: boolean;
      deactivated_at: Date | null;
    }>(
      `SELECT id, email, username, password_hash, is_admin, email_verified_at, birth_year, is_test, password_change_required, deactivated_at
       FROM accounts
       WHERE lower(email) = $1 OR ($2::boolean AND lower(username) = $1)
       ORDER BY CASE WHEN lower(email) = $1 THEN 0 ELSE 1 END
       LIMIT 1
       FOR UPDATE`,
      [identifier, runtimeState.auth.usernameLoginEnabled],
    );
    const account = result.rows[0];
    if (!account || !(await verifyPassword(account.password_hash, input.password))) {
      await client.query('ROLLBACK');
      return errorResponse('invalid_credentials', 'Email or password is incorrect.', 401);
    }
    // F23: a pending deletion blocks the login; the person who asked can only cancel it (`POST /api/account/deletion/cancel`).
    const closing = await readAccountDeletion(client, account.id);
    if (closing) {
      await client.query('ROLLBACK');
      const refusal: AccountClosingLoginError = {
        error: 'account_closing', message: 'The deletion of this account was requested.',
        deleteAfter: closing.deleteAfter.toISOString(), cancellable: closing.requestedBy === 'learner' && closing.deleteAfter.getTime() > now.getTime(),
      };
      return jsonResponse(refusal, 403);
    }
    if (account.deactivated_at) {
      await client.query('ROLLBACK');
      return errorResponse('account_deactivated', 'This account is disabled. Contact the instance operator.', 403);
    }

    await clearLoginAttempts(runtimeState, input.identifier, client);
    if (runtimeState.auth.emailEnabled && !account.email_verified_at) {
      await client.query('COMMIT');
      return errorResponse('email_not_verified', 'Verify your email address before signing in.', 403);
    }

    const created = await createSession(runtimeState, {
      accountId: account.id,
      email: account.email,
      username: account.username,
      isAdmin: account.is_admin,
      emailVerified: account.email_verified_at !== null,
      isTestAccount: account.is_test,
      isMinor: isMinorBirthYear(account.birth_year, now),
      passwordChangeRequired: account.password_change_required,
    }, { client, userAgent: request.headers.get('user-agent') });
    if (account.password_change_required) {
      await client.query(
        `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
         VALUES ($1, $2, 'temporary_password_login', $3)`,
        [randomUUID(), account.id, runtimeState.clock.now()],
      );
    }
    await client.query('COMMIT');
    return jsonResponse(created.session, 200, { 'set-cookie': created.cookie });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

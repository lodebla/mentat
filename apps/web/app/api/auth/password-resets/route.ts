import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { PasswordResetRequestSchema } from '@mentat/contract';
import { hashPassword, hashSecret, revokeAccountSessions } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { scheduleContestationReplies } from '../../../../src/lib/contestation-reply';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const input: unknown = await readJson(request);
  if (!Value.Check(PasswordResetRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid one-time link and password of at least 12 characters.', 400);
  }

  const runtimeState = await getRuntime();
  if (!runtimeState.auth.emailEnabled) {
    return errorResponse('email_unavailable', 'Password recovery by email is not configured.', 404);
  }
  const now = runtimeState.clock.now();
  const tokenHash = hashSecret(input.token);
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ account_id: string; expires_at: Date; consumed_at: Date | null }>(
      `SELECT account_id, expires_at, consumed_at FROM account_email_tokens
       WHERE token_hash = $1 AND purpose = 'reset_password' FOR UPDATE`,
      [tokenHash],
    );
    const token = result.rows[0];
    if (!token || token.consumed_at || token.expires_at <= now) {
      await client.query('ROLLBACK');
      return errorResponse('invalid_link', 'The password-reset link is invalid, expired, or already used.', 400);
    }
    const passwordHash = await hashPassword(input.password);

    await client.query(
      'UPDATE accounts SET password_hash = $2, password_change_required = false WHERE id = $1',
      [token.account_id, passwordHash],
    );
    await revokeAccountSessions(client, token.account_id, now);
    await client.query(
      `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
       VALUES ($1, $2, 'password_reset_by_email', $3)`,
      [randomUUID(), token.account_id, now],
    );
    await client.query('UPDATE account_email_tokens SET consumed_at = $2 WHERE token_hash = $1', [tokenHash, now]);
    await client.query('COMMIT');
    scheduleContestationReplies(runtimeState, token.account_id);
    return jsonResponse({ message: 'Password updated. You can now sign in.' });
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('password_reset_failed', 'The password could not be updated.', 500);
  } finally {
    client.release();
  }
}

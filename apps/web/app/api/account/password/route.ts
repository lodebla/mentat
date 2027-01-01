import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ChangePasswordRequestSchema } from '@mentat/contract';
import {
  authenticatedSession,
  currentSessionTokenHash,
  hashPassword,
  verifyPassword,
} from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { scheduleContestationReplies } from '../../../../src/lib/contestation-reply';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request, { allowPasswordChangeRequired: true });
  const currentTokenHash = currentSessionTokenHash(request);
  if (!session || !currentTokenHash) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const input: unknown = await readJson(request);
  if (!Value.Check(ChangePasswordRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter your current password and a new password of at least 12 characters.', 400);
  }

  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const account = await client.query<{ password_hash: string }>(
      'SELECT password_hash FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR UPDATE',
      [session.accountId],
    );
    if (!account.rows[0]) {
      await client.query('ROLLBACK');
      return errorResponse('unauthorized', 'Sign in to continue.', 401);
    }
    if (!(await verifyPassword(account.rows[0].password_hash, input.currentPassword))) {
      await client.query('ROLLBACK');
      return errorResponse('incorrect_password', 'The current password is incorrect.', 401);
    }

    const now = runtimeState.clock.now();
    const currentSession = await client.query(
      `SELECT 1 FROM sessions WHERE token_hash = $1 AND account_id = $2
       AND revoked_at IS NULL AND expires_at > $3 FOR UPDATE`,
      [currentTokenHash, session.accountId, now],
    );
    if (currentSession.rowCount === 0) {
      await client.query('ROLLBACK');
      return errorResponse('unauthorized', 'Sign in to continue.', 401);
    }

    const passwordHash = await hashPassword(input.newPassword);
    await client.query(
      'UPDATE accounts SET password_hash = $2, password_change_required = false WHERE id = $1',
      [session.accountId, passwordHash],
    );
    await client.query(
      `UPDATE sessions SET revoked_at = $3
       WHERE account_id = $1 AND token_hash <> $2 AND revoked_at IS NULL`,
      [session.accountId, currentTokenHash, now],
    );
    await client.query(
      `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
       VALUES ($1, $2, 'password_changed', $3)`,
      [randomUUID(), session.accountId, now],
    );
    await client.query('COMMIT');
    if (session.passwordChangeRequired) scheduleContestationReplies(runtimeState, session.accountId);
    return jsonResponse({ message: 'Password updated. Other access sessions have been closed.' });
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('password_change_failed', 'The password could not be updated.', 500);
  } finally {
    client.release();
  }
}

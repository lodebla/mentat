import { Value } from '@sinclair/typebox/value';
import { randomUUID } from 'node:crypto';
import { AccountStatusRequestSchema, UuidSchema, type AdminAccount } from '@mentat/contract';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function PATCH(
  request: Request,
  context: { params: Promise<{ accountId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }

  const { accountId } = await context.params;
  if (!Value.Check(UuidSchema, accountId)) return errorResponse('not_found', 'Account not found.', 404);
  const input: unknown = await readJson(request);
  if (!Value.Check(AccountStatusRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose whether the account is active.', 400);
  }

  const now = runtimeState.clock.now();
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{
      id: string;
      email: string;
      username: string | null;
      is_admin: boolean;
      is_test: boolean;
      email_verified_at: Date | null;
      deactivated_at: Date | null;
      created_at: Date;
    }>(
      `SELECT id, email, username, is_admin, email_verified_at, is_test, deactivated_at, created_at
       FROM accounts WHERE id = $1 FOR UPDATE`,
      [accountId],
    );
    const account = result.rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Account not found.', 404);
    }

    const isActive = account.deactivated_at === null;
    if (input.active !== isActive) {
      if (input.active) {
        await client.query('UPDATE accounts SET deactivated_at = NULL WHERE id = $1', [accountId]);
      } else {
        await client.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [accountId, now]);
        await client.query(
          'UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL',
          [accountId, now],
        );
      }
      await client.query(
        `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
         VALUES ($1, $2, $3, $4)`,
        [randomUUID(), accountId, input.active ? 'account_reactivated' : 'account_deactivated', now],
      );
    }

    await client.query('COMMIT');
    const updated: AdminAccount = {
      accountId: account.id,
      email: account.email,
      username: account.username,
      isAdmin: account.is_admin,
      isTest: account.is_test,
      emailVerified: account.email_verified_at !== null,
      active: input.active,
      deactivatedAt: input.active ? null : (account.deactivated_at?.toISOString() ?? now.toISOString()),
      createdAt: account.created_at.toISOString(),
    };
    return jsonResponse(updated);
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('account_status_failed', 'The account status could not be changed.', 500);
  } finally {
    client.release();
  }
}

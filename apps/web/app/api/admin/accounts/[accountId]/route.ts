import { Value } from '@sinclair/typebox/value';
import { randomUUID } from 'node:crypto';
import { AdminAccountUpdateRequestSchema, UuidSchema, type AdminAccount } from '@mentat/contract';
import { authenticatedSession } from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../../src/lib/http';
import { getRuntime, resumeAccountWork } from '../../../../../src/lib/runtime';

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
  if (!Value.Check(AdminAccountUpdateRequestSchema, input)) {
    return errorResponse('invalid_request', 'Choose at least one account setting to change.', 400);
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
      tester_view_enabled: boolean;
      created_at: Date;
    }>(
      `SELECT id, email, username, is_admin, email_verified_at, is_test, deactivated_at, tester_view_enabled, created_at
       FROM accounts WHERE id = $1 FOR UPDATE`,
      [accountId],
    );
    const account = result.rows[0];
    if (!account) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Account not found.', 404);
    }
    // F23: a pending deletion owns the block of the account; only its cancellation lifts it.
    if (input.active !== undefined && (await client.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [accountId])).rowCount) {
      await client.query('ROLLBACK');
      return errorResponse('account_closing', 'The deletion of this account is pending: cancel it to change its access.', 409);
    }

    const isActive = account.deactivated_at === null;
    if (input.active !== undefined && input.active !== isActive) {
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

    const testerViewEnabled = input.testerViewEnabled ?? account.tester_view_enabled;
    if (input.testerViewEnabled !== undefined && input.testerViewEnabled !== account.tester_view_enabled) {
      await client.query(
        `UPDATE accounts
         SET tester_view_enabled = $2,
             tester_view_active = CASE WHEN $2 THEN tester_view_active ELSE false END
         WHERE id = $1`,
        [accountId, testerViewEnabled],
      );
    }

    await client.query('COMMIT');
    if (input.active && !isActive) resumeAccountWork(runtimeState, accountId);
    const updated: AdminAccount = {
      accountId: account.id,
      email: account.email,
      username: account.username,
      isAdmin: account.is_admin,
      isTest: account.is_test,
      emailVerified: account.email_verified_at !== null,
      testerViewEnabled,
      active: input.active ?? isActive,
      deactivatedAt: input.active === true
        ? null
        : account.deactivated_at?.toISOString() ?? (input.active === false ? now.toISOString() : null),
      createdAt: account.created_at.toISOString(),
    };
    return jsonResponse(updated);
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('account_settings_failed', 'The account settings could not be changed.', 500);
  } finally {
    client.release();
  }
}

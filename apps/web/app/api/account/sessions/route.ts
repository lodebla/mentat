import { randomUUID } from 'node:crypto';
import {
  authenticatedSession,
  sessionCookie,
} from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function DELETE(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request, { allowPasswordChangeRequired: true });
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const now = runtimeState.clock.now();
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const revoked = await client.query(
      'UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL RETURNING id',
      [session.accountId, now],
    );
    if ((revoked.rowCount ?? 0) > 0) {
      await client.query(
        `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
         VALUES ($1, $2, 'sessions_revoked', $3)`,
        [randomUUID(), session.accountId, now],
      );
    }
    await client.query('COMMIT');
    return jsonResponse({ message: 'All access sessions have been closed. Sign in again to continue.' }, 200, {
      'set-cookie': sessionCookie(request, '', 0),
    });
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('session_revocation_failed', 'The access sessions could not be closed.', 500);
  } finally {
    client.release();
  }
}

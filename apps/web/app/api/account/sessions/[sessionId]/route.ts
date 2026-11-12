import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { UuidSchema } from '@mentat/contract';
import {
  authenticatedSession,
  currentSessionTokenHash,
  sessionCookieName,
} from '../../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../../src/lib/http';
import { getRuntime } from '../../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function DELETE(
  request: Request,
  context: { params: Promise<{ sessionId: string }> },
): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request, { allowPasswordChangeRequired: true });
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  const { sessionId } = await context.params;
  if (!Value.Check(UuidSchema, sessionId)) return errorResponse('not_found', 'Access session not found.', 404);

  const now = runtimeState.clock.now();
  const currentTokenHash = currentSessionTokenHash(request);
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const revoked = await client.query<{ token_hash: string }>(
      `UPDATE sessions SET revoked_at = $3
       WHERE id = $1 AND account_id = $2 AND revoked_at IS NULL AND expires_at > $3
       RETURNING token_hash`,
      [sessionId, session.accountId, now],
    );
    const revokedSession = revoked.rows[0];
    if (!revokedSession) {
      await client.query('ROLLBACK');
      return errorResponse('not_found', 'Access session not found.', 404);
    }
    await client.query(
      `INSERT INTO account_security_events (id, account_id, event_type, occurred_at)
       VALUES ($1, $2, 'sessions_revoked', $3)`,
      [randomUUID(), session.accountId, now],
    );
    await client.query('COMMIT');

    const headers: Record<string, string> = {};
    if (revokedSession.token_hash === currentTokenHash) {
      const secure = process.env.MENTAT_ALLOW_INSECURE_COOKIES === '1' && process.env.NODE_ENV !== 'production' ? '' : '; Secure';
      headers['set-cookie'] = `${sessionCookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`;
    }
    return jsonResponse({ message: 'The access session has been closed.' }, 200, headers);
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('session_revocation_failed', 'The access session could not be closed.', 500);
  } finally {
    client.release();
  }
}

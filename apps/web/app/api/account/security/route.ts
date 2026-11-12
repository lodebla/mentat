import { currentSessionTokenHash, authenticatedSession, describeUserAgent } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request, { allowPasswordChangeRequired: true });
  const currentTokenHash = currentSessionTokenHash(request);
  if (!session || !currentTokenHash) return errorResponse('unauthorized', 'Sign in to continue.', 401);

  const now = runtimeState.clock.now();
  const [sessions, events] = await Promise.all([
    runtimeState.database.pool.query<{
      id: string;
      token_hash: string;
      user_agent: string | null;
      issued_at: Date;
      last_used_at: Date;
    }>(
      `SELECT id, token_hash, user_agent, issued_at, last_used_at
       FROM sessions
       WHERE account_id = $1 AND revoked_at IS NULL AND expires_at > $2
       ORDER BY last_used_at DESC, issued_at DESC, id`,
      [session.accountId, now],
    ),
    runtimeState.database.pool.query<{
      id: string;
      event_type: string;
      occurred_at: Date;
    }>(
      `SELECT id, event_type, occurred_at FROM account_security_events
       WHERE account_id = $1 ORDER BY occurred_at DESC, id DESC`,
      [session.accountId],
    ),
  ]);

  return jsonResponse({
    sessions: sessions.rows.map((accountSession) => ({
      sessionId: accountSession.id,
      ...describeUserAgent(accountSession.user_agent),
      issuedAt: accountSession.issued_at.toISOString(),
      lastUsedAt: accountSession.last_used_at.toISOString(),
      current: accountSession.token_hash === currentTokenHash,
    })),
    events: events.rows.map((event) => ({
      eventId: event.id,
      eventType: event.event_type,
      occurredAt: event.occurred_at.toISOString(),
    })),
  });
}

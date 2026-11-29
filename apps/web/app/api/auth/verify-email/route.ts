import { Value } from '@sinclair/typebox/value';
import { EmailTokenRequestSchema } from '@mentat/contract';
import { hashSecret } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const input: unknown = await readJson(request);
  if (!Value.Check(EmailTokenRequestSchema, input)) {
    return errorResponse('invalid_request', 'The verification link is invalid or expired.', 400);
  }

  const runtimeState = await getRuntime();
  if (!runtimeState.auth.emailEnabled) {
    return errorResponse('email_unavailable', 'Email verification is not configured.', 404);
  }
  const now = runtimeState.clock.now();
  const client = await runtimeState.database.pool.connect();
  try {
    await client.query('BEGIN');
    const result = await client.query<{ account_id: string; expires_at: Date; consumed_at: Date | null }>(
      `SELECT account_id, expires_at, consumed_at FROM account_email_tokens
       WHERE token_hash = $1 AND purpose = 'verify_email' FOR UPDATE`,
      [hashSecret(input.token)],
    );
    const token = result.rows[0];
    if (!token || token.consumed_at || token.expires_at <= now) {
      await client.query('ROLLBACK');
      return errorResponse('invalid_link', 'The verification link is invalid, expired, or already used.', 400);
    }

    await client.query('UPDATE accounts SET email_verified_at = COALESCE(email_verified_at, $2) WHERE id = $1', [token.account_id, now]);
    await client.query('UPDATE account_email_tokens SET consumed_at = $2 WHERE token_hash = $1', [hashSecret(input.token), now]);
    await client.query('COMMIT');
    return jsonResponse({ message: 'Email address verified. You can now sign in.' });
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('verification_failed', 'The email address could not be verified.', 500);
  } finally {
    client.release();
  }
}

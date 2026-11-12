import { Value } from '@sinclair/typebox/value';
import { EmailAddressRequestSchema } from '@mentat/contract';
import { issueEmailToken } from '../../../../src/lib/auth';
import { logAuthenticationEmailFailure, sendAuthenticationEmail } from '../../../../src/lib/email';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

const verificationMessage = 'If the address needs verification, a one-time link will be sent.';

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  if (!runtimeState.auth.emailEnabled) {
    return errorResponse('email_unavailable', 'Email verification is not configured.', 404);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(EmailAddressRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid email address.', 400);
  }

  const email = input.email.trim().toLowerCase();
  const now = runtimeState.clock.now();
  const client = await runtimeState.database.pool.connect();
  let accountId: string | null = null;
  let token: string | null = null;
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; email_verified_at: Date | null }>(
      'SELECT id, email_verified_at FROM accounts WHERE lower(email) = $1 FOR UPDATE',
      [email],
    );
    const account = existing.rows[0];
    if (account && !account.email_verified_at) {
      accountId = account.id;
      token = await issueEmailToken(client, account.id, 'verify_email', now);
    }
    await client.query('COMMIT');
  } catch {
    await client.query('ROLLBACK').catch(() => undefined);
    return errorResponse('verification_unavailable', 'The request could not be completed. Try again later.', 503);
  } finally {
    client.release();
  }

  if (accountId && token) {
    try {
      await sendAuthenticationEmail({ to: email, purpose: 'verify_email', token });
    } catch (error) {
      logAuthenticationEmailFailure(error);
      return errorResponse('email_delivery_failed', 'The request could not be completed. Try again later.', 503);
    }
  }
  return jsonResponse({ message: verificationMessage }, 202);
}

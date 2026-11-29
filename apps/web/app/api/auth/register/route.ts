import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { ManagedRegistrationRequestSchema } from '@mentat/contract';
import { hashPassword, issueEmailToken, meetsManagedMinimumAge } from '../../../../src/lib/auth';
import { logAuthenticationEmailFailure, sendAuthenticationEmail } from '../../../../src/lib/email';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

const registrationMessage = 'If the address can be used, a one-time verification link will be sent.';

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  if (runtimeState.auth.deploymentMode !== 'managed') {
    return errorResponse('not_found', 'Resource not found.', 404);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(ManagedRegistrationRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid email address and password of at least 12 characters.', 400);
  }

  const email = input.email.trim().toLowerCase();
  const now = runtimeState.clock.now();
  if (input.birthYear > now.getUTCFullYear()) {
    return errorResponse('invalid_request', 'Enter a valid year of birth.', 400);
  }
  if (!meetsManagedMinimumAge(input.birthYear, now)) {
    return errorResponse('minimum_age', 'Managed accounts are available from age 14.', 400);
  }
  const client = await runtimeState.database.pool.connect();
  let verificationToken: string | null = null;
  try {
    await client.query('BEGIN');
    const existing = await client.query<{ id: string; email_verified_at: Date | null; birth_year: number | null }>(
      'SELECT id, email_verified_at, birth_year FROM accounts WHERE lower(email) = $1 FOR UPDATE',
      [email],
    );
    const account = existing.rows[0];
    if (account) {
      if (!account.email_verified_at &&
        (account.birth_year === null || meetsManagedMinimumAge(account.birth_year, now))) {
        verificationToken = await issueEmailToken(client, account.id, 'verify_email', now);
      }
    } else {
      const accountId = randomUUID();
      const passwordHash = await hashPassword(input.password);
      await client.query(
        'INSERT INTO accounts (id, email, password_hash, is_admin, birth_year, created_at) VALUES ($1, $2, $3, false, $4, $5)',
        [accountId, email, passwordHash, input.birthYear, now],
      );
      verificationToken = await issueEmailToken(client, accountId, 'verify_email', now);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errorCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (errorCode !== '23505') {
      return errorResponse('registration_failed', 'The account could not be registered.', 500);
    }
  } finally {
    client.release();
  }

  if (verificationToken) {
    try {
      await sendAuthenticationEmail({ to: email, purpose: 'verify_email', token: verificationToken });
    } catch (error) {
      logAuthenticationEmailFailure(error);
      return errorResponse('email_delivery_failed', 'The request could not be completed. Try again later.', 503);
    }
  }
  return jsonResponse({ message: registrationMessage }, 202);
}

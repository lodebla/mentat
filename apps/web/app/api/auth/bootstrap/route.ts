import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { BootstrapRequestSchema } from '@mentat/contract';
import { isMinorBirthYear } from '@mentat/engine';
import { createSession, hashPassword, hashSecret, issueEmailToken } from '../../../../src/lib/auth';
import { logAuthenticationEmailFailure, sendAuthenticationEmail } from '../../../../src/lib/email';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  if (runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('not_found', 'Resource not found.', 404);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(BootstrapRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid one-time code, email, and password of at least 12 characters.', 400);
  }
  if (!runtimeState.auth.usernameLoginEnabled && input.username !== undefined) {
    return errorResponse('invalid_request', 'Username login is disabled for this instance.', 400);
  }
  if (input.birthYear > runtimeState.clock.now().getUTCFullYear()) {
    return errorResponse('invalid_request', 'Enter a valid year of birth.', 400);
  }

  const now = runtimeState.clock.now();
  const accountId = randomUUID();
  const client = await runtimeState.database.pool.connect();
  let verificationToken: string | null = null;
  const email = input.email.trim().toLowerCase();
  const username = input.username?.trim().toLowerCase() ?? null;

  try {
    await client.query('BEGIN');
    // Open until the first administrator exists, and again once the last one was deleted (F23), with a code issued after that deletion.
    const administrators = await client.query('SELECT 1 FROM accounts WHERE is_admin LIMIT 1');
    if (administrators.rowCount) {
      await client.query('ROLLBACK');
      return errorResponse('bootstrap_closed', 'The first account has already been created.', 409);
    }

    const code = await client.query<{ expires_at: Date; consumed_at: Date | null }>(
      'SELECT expires_at, consumed_at FROM bootstrap_codes WHERE token_hash = $1 FOR UPDATE',
      [hashSecret(input.code)],
    );
    const record = code.rows[0];
    if (!record || record.consumed_at || record.expires_at <= now) {
      await client.query('ROLLBACK');
      return errorResponse('bootstrap_code_invalid', 'The one-time code is invalid, expired, or already used.', 403);
    }

    const passwordHash = await hashPassword(input.password);
    await client.query(
      'INSERT INTO accounts (id, email, username, password_hash, is_admin, birth_year, created_at) VALUES ($1, $2, $3, $4, true, $5, $6)',
      [accountId, email, username, passwordHash, input.birthYear, now],
    );
    if (runtimeState.auth.emailEnabled) {
      verificationToken = await issueEmailToken(client, accountId, 'verify_email', now);
    }
    await client.query('UPDATE bootstrap_codes SET consumed_at = $2 WHERE token_hash = $1', [hashSecret(input.code), now]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errorCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
    console.error('Account bootstrap failed with database code:', errorCode ?? 'unknown');
    if (errorCode === '23505') {
      return errorResponse('bootstrap_closed', 'The first account has already been created.', 409);
    }
    return errorResponse('bootstrap_failed', 'The first account could not be created.', 500);
  } finally {
    client.release();
  }

  if (verificationToken) {
    try {
      await sendAuthenticationEmail({ to: email, purpose: 'verify_email', token: verificationToken });
    } catch (error) {
      logAuthenticationEmailFailure(error);
      return errorResponse('email_delivery_failed', 'The account was created, but its verification email could not be sent.', 503);
    }
    return jsonResponse({ message: 'Check your email for a one-time verification link before signing in.' }, 202);
  }

  const created = await createSession(runtimeState, {
    accountId,
    email,
    username,
    isAdmin: true,
    emailVerified: false,
    isTestAccount: false,
    isMinor: isMinorBirthYear(input.birthYear, now),
    passwordChangeRequired: false,
  }, { userAgent: request.headers.get('user-agent') });
  return jsonResponse(created.session, 201, { 'set-cookie': created.cookie });
}

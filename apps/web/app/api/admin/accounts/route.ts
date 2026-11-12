import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { CreateAccountRequestSchema, type AdminAccount } from '@mentat/contract';
import { authenticatedSession, hashPassword, issueEmailToken } from '../../../../src/lib/auth';
import { logAuthenticationEmailFailure, sendAuthenticationEmail } from '../../../../src/lib/email';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function GET(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }

  const result = await runtimeState.database.pool.query<{
    id: string;
    email: string;
    username: string | null;
    is_admin: boolean;
    email_verified_at: Date | null;
    is_test: boolean;
    deactivated_at: Date | null;
    tester_view_enabled: boolean;
    created_at: Date;
  }>(
    `SELECT id, email, username, is_admin, email_verified_at, is_test, deactivated_at, tester_view_enabled, created_at
     FROM accounts ORDER BY created_at, id`,
  );
  const accounts: AdminAccount[] = result.rows.map((account) => ({
    accountId: account.id,
    email: account.email,
    username: account.username,
    isAdmin: account.is_admin,
    emailVerified: account.email_verified_at !== null,
    isTest: account.is_test,
    testerViewEnabled: account.tester_view_enabled,
    active: account.deactivated_at === null,
    deactivatedAt: account.deactivated_at?.toISOString() ?? null,
    createdAt: account.created_at.toISOString(),
  }));
  return jsonResponse(accounts);
}

export async function POST(request: Request): Promise<Response> {
  const runtimeState = await getRuntime();
  const session = await authenticatedSession(runtimeState, request);
  if (!session) return errorResponse('unauthorized', 'Sign in to continue.', 401);
  if (!session.isAdmin || runtimeState.auth.deploymentMode !== 'self-hosted') {
    return errorResponse('forbidden', 'Administrator access is required.', 403);
  }

  const input: unknown = await readJson(request);
  if (!Value.Check(CreateAccountRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid email, year of birth, and password of at least 12 characters.', 400);
  }
  if (!runtimeState.auth.usernameLoginEnabled && input.username !== undefined) {
    return errorResponse('invalid_request', 'Username login is disabled for this instance.', 400);
  }

  const accountId = randomUUID();
  const email = input.email.trim().toLowerCase();
  const username = input.username?.trim().toLowerCase() ?? null;
  const now = runtimeState.clock.now();
  if (input.birthYear > now.getUTCFullYear()) {
    return errorResponse('invalid_request', 'Enter a valid year of birth.', 400);
  }
  const passwordHash = await hashPassword(input.password);
  const client = await runtimeState.database.pool.connect();
  let verificationToken: string | null = null;
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO accounts (id, email, username, password_hash, is_admin, birth_year, is_test, created_at) VALUES ($1, $2, $3, $4, false, $5, $6, $7)',
      [accountId, email, username, passwordHash, input.birthYear, input.isTest ?? false, now],
    );
    if (runtimeState.auth.emailEnabled) {
      verificationToken = await issueEmailToken(client, accountId, 'verify_email', now);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errorCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (errorCode === '23505') {
      return errorResponse('account_exists', 'An account with that email or username already exists.', 409);
    }
    return errorResponse('account_creation_failed', 'The account could not be created.', 500);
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
  }

  const account: AdminAccount = {
    accountId,
    email,
    username,
    isAdmin: false,
    emailVerified: false,
    isTest: input.isTest ?? false,
    testerViewEnabled: false,
    active: true,
    deactivatedAt: null,
    createdAt: now.toISOString(),
  };
  return jsonResponse(account, 201);
}

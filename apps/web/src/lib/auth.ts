import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import argon2 from 'argon2';
import type { Session } from '@mentat/contract';
import type { WebRuntime } from './runtime.js';

export const sessionCookieName = 'mentat_session';
const sessionLifetimeSeconds = 30 * 24 * 60 * 60;
const loginAttemptLimit = 5;
const loginWindowMilliseconds = 15 * 60 * 1000;
const emailTokenLifetimeMilliseconds = 30 * 60 * 1000;

export type EmailTokenPurpose = 'verify_email' | 'reset_password';

export interface SessionAccount {
  readonly accountId: string;
  readonly email: string;
  readonly username: string | null;
  readonly isAdmin: boolean;
  readonly emailVerified: boolean;
  readonly isTestAccount: boolean;
  readonly isMinor: boolean;
}

export function isMinorBirthYear(birthYear: number | null, now: Date): boolean {
  return birthYear === null || now.getUTCFullYear() <= birthYear + 18;
}

export function meetsManagedMinimumAge(birthYear: number, now: Date): boolean {
  return birthYear <= now.getUTCFullYear() - 14;
}

export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

export async function hashPassword(password: string): Promise<string> {
  return argon2.hash(password, { type: argon2.argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 });
}

export async function verifyPassword(hash: string, password: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, password);
  } catch {
    return false;
  }
}

export async function issueEmailToken(
  client: PoolClient,
  accountId: string,
  purpose: EmailTokenPurpose,
  now: Date,
): Promise<string> {
  await client.query('DELETE FROM account_email_tokens WHERE expires_at <= $1', [now]);
  const token = randomBytes(32).toString('base64url');
  await client.query(
    'UPDATE account_email_tokens SET consumed_at = $3 WHERE account_id = $1 AND purpose = $2 AND consumed_at IS NULL',
    [accountId, purpose, now],
  );
  await client.query(
    'INSERT INTO account_email_tokens (token_hash, account_id, purpose, issued_at, expires_at) VALUES ($1, $2, $3, $4, $5)',
    [hashSecret(token), accountId, purpose, now, new Date(now.getTime() + emailTokenLifetimeMilliseconds)],
  );
  return token;
}

export async function createSession(
  runtime: WebRuntime,
  account: SessionAccount,
  client?: PoolClient,
): Promise<{ session: Session; cookie: string }> {
  const token = randomBytes(32).toString('base64url');
  const issuedAt = runtime.clock.now();
  const expiresAt = new Date(issuedAt.getTime() + sessionLifetimeSeconds * 1000);
  await (client ?? runtime.database.pool).query(
    'INSERT INTO sessions (token_hash, account_id, issued_at, expires_at) VALUES ($1, $2, $3, $4)',
    [hashSecret(token), account.accountId, issuedAt, expiresAt],
  );

  const secure = process.env.MENTAT_ALLOW_INSECURE_COOKIES === '1' && process.env.NODE_ENV !== 'production' ? '' : '; Secure';
  return {
    session: account,
    cookie: `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeSeconds}${secure}`,
  };
}

export async function authenticatedSession(runtime: WebRuntime, request: Request): Promise<Session | null> {
  const token = readCookie(request.headers.get('cookie'), sessionCookieName);
  if (!token) {
    return null;
  }

  const now = runtime.clock.now();
  const result = await runtime.database.pool.query<{
    account_id: string;
    email: string;
    username: string | null;
    is_admin: boolean;
    email_verified_at: Date | null;
    birth_year: number | null;
    is_test: boolean;
  }>(
    `SELECT a.id AS account_id, a.email, a.username, a.is_admin, a.email_verified_at, a.birth_year, a.is_test
     FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`,
    [hashSecret(token), now],
  );
  const account = result.rows[0];
  return account
    ? {
        accountId: account.account_id,
        email: account.email,
        username: account.username,
        isAdmin: account.is_admin,
        emailVerified: account.email_verified_at !== null,
        isTestAccount: account.is_test,
        isMinor: isMinorBirthYear(account.birth_year, now),
      }
    : null;
}

export async function consumeLoginAttempt(runtime: WebRuntime, identifier: string): Promise<boolean> {
  const now = runtime.clock.now();
  await runtime.database.pool.query('DELETE FROM auth_rate_limits WHERE window_started_at <= $1', [
    new Date(now.getTime() - loginWindowMilliseconds),
  ]);
  const result = await runtime.database.pool.query<{ attempts: number }>(
    `INSERT INTO auth_rate_limits (key_hash, window_started_at, attempts)
     VALUES ($1, $2, 1)
     ON CONFLICT (key_hash) DO UPDATE SET
       window_started_at = CASE
         WHEN auth_rate_limits.window_started_at <= $3 THEN $2
         ELSE auth_rate_limits.window_started_at
       END,
       attempts = CASE
         WHEN auth_rate_limits.window_started_at <= $3 THEN 1
         ELSE auth_rate_limits.attempts + 1
       END
     RETURNING attempts`,
    [hashSecret(identifier.trim().toLowerCase()), now, new Date(now.getTime() - loginWindowMilliseconds)],
  );
  return (result.rows[0]?.attempts ?? 0) > loginAttemptLimit;
}

export async function clearLoginAttempts(
  runtime: WebRuntime,
  identifier: string,
  client?: PoolClient,
): Promise<void> {
  await (client ?? runtime.database.pool).query('DELETE FROM auth_rate_limits WHERE key_hash = $1', [
    hashSecret(identifier.trim().toLowerCase()),
  ]);
}

export async function revokeAccountSessions(client: PoolClient, accountId: string, now: Date): Promise<void> {
  await client.query(
    'UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL',
    [accountId, now],
  );
}

function readCookie(header: string | null, name: string): string | null {
  if (!header) {
    return null;
  }
  for (const item of header.split(';')) {
    const separator = item.indexOf('=');
    if (separator < 0 || item.slice(0, separator).trim() !== name) {
      continue;
    }
    return item.slice(separator + 1).trim();
  }
  return null;
}

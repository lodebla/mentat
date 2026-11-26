import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import argon2 from 'argon2';
import type { Session } from '@mentat/contract';
import { isMinorBirthYear } from '@mentat/engine';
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
  readonly passwordChangeRequired: boolean;
}

export function meetsManagedMinimumAge(birthYear: number, now: Date): boolean {
  return birthYear <= now.getUTCFullYear() - 14;
}

interface CreateSessionOptions {
  readonly client?: PoolClient;
  readonly userAgent?: string | null;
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
  options: CreateSessionOptions = {},
): Promise<{ session: Session; cookie: string }> {
  const token = randomBytes(32).toString('base64url');
  const issuedAt = runtime.clock.now();
  const expiresAt = new Date(issuedAt.getTime() + sessionLifetimeSeconds * 1000);
  await (options.client ?? runtime.database.pool).query(
    `INSERT INTO sessions (id, token_hash, account_id, user_agent, issued_at, last_used_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $5, $6)`,
    [randomUUID(), hashSecret(token), account.accountId, options.userAgent?.slice(0, 512) ?? null, issuedAt, expiresAt],
  );

  const secure = process.env.MENTAT_ALLOW_INSECURE_COOKIES === '1' && process.env.NODE_ENV !== 'production' ? '' : '; Secure';
  return {
    session: account,
    cookie: `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeSeconds}${secure}`,
  };
}

export async function authenticatedSession(
  runtime: WebRuntime,
  request: Request,
  options: { readonly allowPasswordChangeRequired?: boolean } = {},
): Promise<Session | null> {
  const tokenHash = currentSessionTokenHash(request);
  if (!tokenHash) {
    return null;
  }

  const now = runtime.clock.now();
  const result = await runtime.database.pool.query<{
    session_id: string;
    account_id: string;
    email: string;
    username: string | null;
    is_admin: boolean;
    email_verified_at: Date | null;
    birth_year: number | null;
    is_test: boolean;
    password_change_required: boolean;
  }>(
    `UPDATE sessions AS s
     SET last_used_at = $2
     FROM accounts AS a
     WHERE s.account_id = a.id AND s.token_hash = $1
       AND s.revoked_at IS NULL AND s.expires_at > $2
       AND a.deactivated_at IS NULL
       AND ($3::boolean OR NOT a.password_change_required)
     RETURNING s.id AS session_id, a.id AS account_id, a.email, a.username, a.is_admin,
               a.email_verified_at, a.birth_year, a.is_test, a.password_change_required`,
    [tokenHash, now, options.allowPasswordChangeRequired === true],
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
        passwordChangeRequired: account.password_change_required,
      }
    : null;
}

export function currentSessionTokenHash(request: Request): string | null {
  const token = readCookie(request.headers.get('cookie'), sessionCookieName);
  return token ? hashSecret(token) : null;
}
export function describeUserAgent(userAgent: string | null): { readonly browser: string; readonly device: string } {
  const value = userAgent ?? '';
  const browser = /\bEdg\//i.test(value) ? 'Edge'
    : /\bOPR\//i.test(value) ? 'Opera'
      : /\bFirefox\//i.test(value) ? 'Firefox'
        : /Chrome\//i.test(value) ? 'Chrome'
          : /\bSafari\//i.test(value) ? 'Safari'
            : 'Browser non identificato';
  const device = /\b(?:iPhone|iPad|iPod)\b/i.test(value) ? 'iOS'
    : /\bAndroid\b/i.test(value) ? 'Android'
      : /\bWindows\b/i.test(value) ? 'Windows'
        : /\bMacintosh\b|\bMac OS X\b/i.test(value) ? 'macOS'
          : /\bLinux\b/i.test(value) ? 'Linux'
            : /\bCrOS\b/i.test(value) ? 'ChromeOS'
              : 'Dispositivo non identificato';
  return { browser, device };
}


export async function consumeLoginAttempt(runtime: WebRuntime, identifier: string): Promise<boolean> {
  return consumeAttempt(runtime, hashSecret(identifier.trim().toLowerCase()), loginAttemptLimit);
}

/**
 * F23: the cancellation without a session has limits of its own, apart from the login's (whose exhaustion by whoever knows the email would
 * otherwise make a deletion irreversible): per identifier and client address, then per identifier from every client, high enough that a
 * single client cannot use it up (it stops at its own limit first). The address is the first `x-forwarded-for` entry, which the server
 * sets from the connection and a reverse proxy must overwrite. True when the attempt is refused.
 */
export async function consumeAccountDeletionCancelAttempt(
  runtime: WebRuntime,
  identifier: string,
  clientAddress: string,
  limits: { readonly perClient: number; readonly perIdentifier: number },
): Promise<boolean> {
  const normalized = identifier.trim().toLowerCase();
  if (await consumeAttempt(runtime, hashSecret(`f23-cancel-client:${clientAddress}:${normalized}`), limits.perClient)) return true;
  return consumeAttempt(runtime, accountDeletionCancelKey(normalized), limits.perIdentifier);
}

export function accountDeletionCancelKey(identifier: string): string {
  return hashSecret(`f23-cancel:${identifier.trim().toLowerCase()}`);
}

/** F23: wrong passwords in a deletion request are limited per account, a stolen session cannot try them without end. */
export async function consumeAccountDeletionPasswordAttempt(runtime: WebRuntime, accountId: string, limit: number): Promise<boolean> {
  return consumeAttempt(runtime, accountDeletionPasswordKey(accountId), limit);
}

export function accountDeletionPasswordKey(accountId: string): string {
  return hashSecret(`f23-password:${accountId}`);
}

export function requestClientAddress(request: Request): string {
  return request.headers.get('x-forwarded-for')?.split(',', 1)[0]?.trim() || 'unknown';
}

async function consumeAttempt(runtime: WebRuntime, keyHash: string, limit: number): Promise<boolean> {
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
    [keyHash, now, new Date(now.getTime() - loginWindowMilliseconds)],
  );
  return (result.rows[0]?.attempts ?? 0) > limit;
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

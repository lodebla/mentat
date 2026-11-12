import { createHash, randomBytes } from 'node:crypto';
import argon2 from 'argon2';
import type { Session } from '@mentat/contract';
import type { WebRuntime } from './runtime.js';

export const sessionCookieName = 'mentat_session';
const sessionLifetimeSeconds = 30 * 24 * 60 * 60;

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

export async function createSession(runtime: WebRuntime, accountId: string, email: string): Promise<{ session: Session; cookie: string }> {
  const token = randomBytes(32).toString('base64url');
  const issuedAt = runtime.clock.now();
  const expiresAt = new Date(issuedAt.getTime() + sessionLifetimeSeconds * 1000);
  await runtime.database.pool.query(
    'INSERT INTO sessions (token_hash, account_id, issued_at, expires_at) VALUES ($1, $2, $3, $4)',
    [hashSecret(token), accountId, issuedAt, expiresAt],
  );

  const secure = process.env.MENTAT_ALLOW_INSECURE_COOKIES === '1' && process.env.NODE_ENV !== 'production' ? '' : '; Secure';
  return {
    session: { accountId, email },
    cookie: `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionLifetimeSeconds}${secure}`,
  };
}

export async function authenticatedSession(runtime: WebRuntime, request: Request): Promise<Session | null> {
  const token = readCookie(request.headers.get('cookie'), sessionCookieName);
  if (!token) {
    return null;
  }

  const result = await runtime.database.pool.query<{ account_id: string; email: string }>(
    `SELECT a.id AS account_id, a.email
     FROM sessions s JOIN accounts a ON a.id = s.account_id
     WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`,
    [hashSecret(token), runtime.clock.now()],
  );
  const account = result.rows[0];
  return account ? { accountId: account.account_id, email: account.email } : null;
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

import { randomUUID } from 'node:crypto';
import { Value } from '@sinclair/typebox/value';
import { BootstrapRequestSchema } from '@mentat/contract';
import { createSession, hashPassword, hashSecret } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const input: unknown = await readJson(request);
  if (!Value.Check(BootstrapRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid one-time code, email, and password of at least 12 characters.', 400);
  }

  const runtimeState = await getRuntime();
  const now = runtimeState.clock.now();
  const accountId = randomUUID();
  const passwordHash = await hashPassword(input.password);
  const client = await runtimeState.database.pool.connect();

  try {
    await client.query('BEGIN');
    const count = await client.query<{ count: number }>('SELECT count(*)::int AS count FROM accounts');
    if ((count.rows[0]?.count ?? 0) > 0) {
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

    const email = input.email.trim().toLowerCase();
    await client.query(
      'INSERT INTO accounts (id, email, password_hash, is_admin, created_at) VALUES ($1, $2, $3, true, $4)',
      [accountId, email, passwordHash, now],
    );
    await client.query('UPDATE bootstrap_codes SET consumed_at = $2 WHERE token_hash = $1', [hashSecret(input.code), now]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    const errorCode = error && typeof error === 'object' && 'code' in error ? error.code : null;
    if (errorCode === '23505') {
      return errorResponse('bootstrap_closed', 'The first account has already been created.', 409);
    }
    console.error('Account bootstrap failed:', error);
    return errorResponse('bootstrap_failed', 'The first account could not be created.', 500);
  } finally {
    client.release();
  }

  const created = await createSession(runtimeState, accountId, input.email.trim().toLowerCase());
  return jsonResponse(created.session, 201, { 'set-cookie': created.cookie });
}

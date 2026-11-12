import { Value } from '@sinclair/typebox/value';
import { LoginRequestSchema } from '@mentat/contract';
import { createSession, verifyPassword } from '../../../../src/lib/auth';
import { errorResponse, jsonResponse, readJson } from '../../../../src/lib/http';
import { getRuntime } from '../../../../src/lib/runtime';

export const runtime = 'nodejs';

export async function POST(request: Request): Promise<Response> {
  const input: unknown = await readJson(request);
  if (!Value.Check(LoginRequestSchema, input)) {
    return errorResponse('invalid_request', 'Enter a valid email and password.', 400);
  }

  const runtimeState = await getRuntime();
  const result = await runtimeState.database.pool.query<{ id: string; email: string; password_hash: string }>(
    'SELECT id, email, password_hash FROM accounts WHERE lower(email) = lower($1)',
    [input.email.trim()],
  );
  const account = result.rows[0];
  if (!account || !(await verifyPassword(account.password_hash, input.password))) {
    return errorResponse('invalid_credentials', 'Email or password is incorrect.', 401);
  }

  const created = await createSession(runtimeState, account.id, account.email);
  return jsonResponse(created.session, 200, { 'set-cookie': created.cookie });
}

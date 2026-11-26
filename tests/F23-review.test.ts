import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// F23 review M1 and L1: the cancellation of a deletion (one-time code, password path under the login's limit) and the password limit.
let environment: TestEnvironment | undefined;
let admin: MentatClient;
let adminCookie = '';
let counter = 0;

function client(onCookie: (cookie: string) => void = () => undefined): MentatClient {
  let cookie = '';
  return new MentatClient({
    baseUrl: environment!.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) {
        cookie = setCookie.split(';', 1)[0] ?? '';
        onCookie(cookie);
      }
      return response;
    },
  });
}

async function learner(): Promise<{ email: string; password: string; accountId: string; client: MentatClient }> {
  counter += 1;
  const email = `f23-review-${counter}@example.test`;
  const password = `a-long-f23-review-${counter}-password`;
  const { accountId } = await admin.createAccount({ email, password, birthYear: 1994 });
  const own = client();
  await own.login({ identifier: email, password });
  return { email, password, accountId, client: own };
}

const post = (path: string, body: unknown) => fetch(`${environment!.baseUrl!}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const answer = async (response: Response) => ({ status: response.status, body: await response.text() });

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  admin = client((cookie) => { adminCookie = cookie; });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'f23-review-admin@example.test', password: 'a-long-f23-review-admin-password', birthYear: 1985 });
}, 300_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

describe('F23 review: cancellation and attempt limits of the deletion', () => {
  it('the holder cancels with the one-time code even when an attacker used up the login limit; a wrong or used code is 401', async () => {
    const ada = await learner();
    const receipt = await ada.client.requestAccountDeletion({ commandId: newCommandId(), password: ada.password, confirm: true });
    // 128 random bits, base64url; the database holds only its hash.
    expect(receipt.cancelCode).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const database = createDatabase(environment!.databaseUrl);
    try {
      const stored = (await database.pool.query<{ cancel_code_hash: string | null }>(
        'SELECT cancel_code_hash FROM account_deletion_requests WHERE id = $1', [receipt.requestId],
      )).rows[0];
      expect(stored?.cancel_code_hash).toBe(createHash('sha256').update(receipt.cancelCode!).digest('hex'));
    } finally {
      await database.pool.end();
    }
    // Whoever knows the email uses up the login's limit, which the password path shares.
    for (let attempt = 0; attempt < 6; attempt += 1) await post('/api/auth/login', { identifier: ada.email, password: 'wrong-password-f23' });
    expect((await post('/api/account/deletion/cancel', { identifier: ada.email, password: ada.password })).status).toBe(429);
    // Wrong codes have no limit and never block the right one.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      expect((await post('/api/account/deletion/cancel', { identifier: ada.email, cancelCode: `wrong-code-${attempt}` })).status).toBe(401);
    }
    const cancelled = await post('/api/account/deletion/cancel', { identifier: ada.email, cancelCode: receipt.cancelCode });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ status: 'cancelled' });
    // One use only.
    expect((await post('/api/account/deletion/cancel', { identifier: ada.email, cancelCode: receipt.cancelCode })).status).toBe(401);
  }, 120_000);

  it('the password path answers the same 401 for a missing account, an account without a request of its own and a wrong password', async () => {
    const bruno = await learner();
    const cara = await learner();
    await cara.client.requestAccountDeletion({ commandId: newCommandId(), password: cara.password, confirm: true });
    const missing = await answer(await post('/api/account/deletion/cancel', { identifier: 'f23-review-nobody@example.test', password: 'a-long-f23-review-password' }));
    const noRequest = await answer(await post('/api/account/deletion/cancel', { identifier: bruno.email, password: bruno.password }));
    const wrongPassword = await answer(await post('/api/account/deletion/cancel', { identifier: cara.email, password: 'wrong-password-f23' }));
    expect(missing.status).toBe(401);
    expect(noRequest).toEqual(missing);
    expect(wrongPassword).toEqual(missing);
    // The right password of the holder still cancels.
    expect((await post('/api/account/deletion/cancel', { identifier: cara.email, password: cara.password })).status).toBe(200);
  }, 120_000);

  it('a request of the administrator gives no code, and the learner cannot cancel it with the password', async () => {
    const dario = await learner();
    const response = await fetch(`${environment!.baseUrl!}/api/admin/accounts/${dario.accountId}/deletion`, {
      method: 'POST', headers: { 'content-type': 'application/json', cookie: adminCookie }, body: JSON.stringify({ commandId: newCommandId(), confirm: true }),
    });
    expect(response.status).toBe(202);
    expect((await response.json() as { cancelCode: unknown }).cancelCode).toBeNull();
    const missing = await answer(await post('/api/account/deletion/cancel', { identifier: 'f23-review-nobody@example.test', password: 'a-long-f23-review-password' }));
    expect(await answer(await post('/api/account/deletion/cancel', { identifier: dario.email, password: dario.password }))).toEqual(missing);
  }, 120_000);

  it('limits the wrong passwords of a deletion request made with a session', async () => {
    const bruno = await learner();
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      statuses.push(await bruno.client.requestAccountDeletion({ commandId: newCommandId(), password: 'wrong-password-f23', confirm: true })
        .then(() => 202, (error: { status?: number }) => error.status ?? 0));
    }
    expect(statuses).toEqual([403, 403, 403, 403, 403]);
    // The sixth attempt is refused before the password is even checked, the right one included.
    await expect(bruno.client.requestAccountDeletion({ commandId: newCommandId(), password: bruno.password, confirm: true }))
      .rejects.toMatchObject({ status: 429 });
  }, 120_000);
});

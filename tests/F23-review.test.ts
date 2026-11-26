import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// F23 review M1 and L1: the attempt limits around the password of a deletion.
let environment: TestEnvironment | undefined;
let admin: MentatClient;
let counter = 0;

function client(): MentatClient {
  let cookie = '';
  return new MentatClient({
    baseUrl: environment!.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
}

async function learner(): Promise<{ email: string; password: string; client: MentatClient }> {
  counter += 1;
  const email = `f23-review-${counter}@example.test`;
  const password = `a-long-f23-review-${counter}-password`;
  await admin.createAccount({ email, password, birthYear: 1994 });
  const own = client();
  await own.login({ identifier: email, password });
  return { email, password, client: own };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${environment!.baseUrl!}${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  admin = client();
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'f23-review-admin@example.test', password: 'a-long-f23-review-admin-password', birthYear: 1985 });
}, 300_000);

afterAll(async () => {
  await environment?.close();
}, 120_000);

describe('F23 review: attempt limits of the deletion', () => {
  it('failed cancellations from one address, and the exhausted login limit, do not stop the cancellation from another address', async () => {
    const ada = await learner();
    await ada.client.requestAccountDeletion({ commandId: newCommandId(), password: ada.password, confirm: true });
    // Whoever knows the email uses up the login's limit and the cancellation's limit of its own address.
    for (let attempt = 0; attempt < 6; attempt += 1) await post('/api/auth/login', { identifier: ada.email, password: 'wrong-password-f23' });
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 6; attempt += 1) {
      statuses.push((await post('/api/account/deletion/cancel', { identifier: ada.email, password: 'wrong-password-f23' }, { 'x-forwarded-for': '203.0.113.7' })).status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
    expect((await post('/api/account/deletion/cancel', { identifier: ada.email, password: ada.password }, { 'x-forwarded-for': '203.0.113.7' })).status).toBe(429);
    const cancelled = await post('/api/account/deletion/cancel', { identifier: ada.email, password: ada.password }, { 'x-forwarded-for': '198.51.100.20' });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ status: 'cancelled' });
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

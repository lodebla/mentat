import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
beforeAll(async () => { environment = await createTestEnvironment({ startWeb: true }); }, 90_000);
afterAll(async () => { await environment?.close(); }, 30_000);

it('reports capabilities only to the instance administrator', async () => {
  const base = environment.baseUrl!;
  expect((await fetch(`${base}/api/admin/capabilities`)).status).toBe(401);
  const code = await createBootstrapCode(environment);
  const response = await fetch(`${base}/api/auth/bootstrap`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, email: 'admin@example.test', password: 'a-long-test-password', birthYear: 1990 }),
  });
  expect(response.status).toBe(201);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const client = new MentatClient({ baseUrl: base, fetch: (input, init = {}) => {
    const headers = new Headers(init.headers);
    headers.set('cookie', cookie);
    return fetch(input, { ...init, headers });
  } });
  expect(await client.getCapabilities()).toMatchObject({ email: { available: false, reason: expect.any(String) } });
}, 30_000);

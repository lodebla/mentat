// I03: who reads the personal reading. The owner only, an administrator included among the others; a test account reads its own
// dashboard, marked out of the real sample of §17.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let admin: MentatClient;
let adminCookie = '';

const clientWith = (jar: { cookie: string }) => new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (jar.cookie) headers.set('cookie', jar.cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
} });

async function login(email: string, password: string): Promise<{ cookie: string }> {
  const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password }) });
  expect(response.status).toBe(200);
  return { cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
}

const reading = (projectId: string, cookie: string) => fetch(`${environment.baseUrl}/api/projects/${projectId}/progress-reading`, { headers: { cookie } });

describe('I03: the personal reading belongs to its learner', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true });
    const jar = { cookie: '' };
    admin = clientWith(jar);
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'i03-admin@example.test', password: 'a-long-i03-admin-password', birthYear: 1990 });
    adminCookie = jar.cookie;
  }, 180_000);

  afterAll(async () => { await environment?.close(); }, 60_000);

  it('an administrator cannot read another learner’s reading; a test account reads its own, out of the real sample', async () => {
    await admin.createAccount({ email: 'i03-learner@example.test', password: 'a-long-i03-learner-password', birthYear: 1991 });
    const learnerJar = await login('i03-learner@example.test', 'a-long-i03-learner-password');
    const { projectId } = await clientWith(learnerJar).createProject({ commandId: newCommandId(), topic: 'Statistica', goal: { expectedKnowledge: 'Media', expectedCapabilities: 'Calcolare' } });
    const own = await reading(projectId, learnerJar.cookie);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ realSample: true, measures: expect.any(Array) });
    expect([403, 404]).toContain((await reading(projectId, adminCookie)).status);

    await admin.createAccount({ email: 'i03-tester@example.test', password: 'a-long-i03-tester-password', birthYear: 1992, isTest: true });
    const testerJar = await login('i03-tester@example.test', 'a-long-i03-tester-password');
    const tester = await clientWith(testerJar).createProject({ commandId: newCommandId(), topic: 'Prove', goal: { expectedKnowledge: 'Prove', expectedCapabilities: 'Provare' } });
    const testerReading = await reading(tester.projectId, testerJar.cookie);
    expect(testerReading.status).toBe(200);
    expect(await testerReading.json()).toMatchObject({ realSample: false });
    expect([403, 404]).toContain((await reading(tester.projectId, learnerJar.cookie)).status);
  }, 300_000);
});

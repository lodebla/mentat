// FINAL (revisione, voce Spec 2): richieste che cambiano lo stato da un altro sito. Il cookie `SameSite=Strict` protegge i
// comandi con sessione ma non il login: un form cross-site poteva autenticare la vittima nell'account dell'attaccante.
// Regola: un `Origin` presente deve essere quello dell'istanza; un browser (che manda `Sec-Fetch-Site`) deve mandare
// `Origin`; senza `Origin` (CLI, SDK in Node) il corpo deve essere `application/json`, che un form non sa inviare.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
const email = 'cross-site@example.test';
const password = 'a-cross-site-password';
let cookie = '';

async function login(headers: Record<string, string>, body = JSON.stringify({ identifier: email, password })): Promise<Response> {
  return fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers, body });
}

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  const client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const response = await fetch(input, init);
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
  await client.bootstrap({ code: await createBootstrapCode(environment), email, password, birthYear: 1990 });
}, 120_000);

afterAll(async () => {
  await environment?.close();
});

describe('cross-site requests', () => {
  it('refuses a login from another origin or from a form, and accepts the instance and non-browser clients', async () => {
    const foreign = await login({ 'content-type': 'application/json', origin: 'https://attacker.example' });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get('set-cookie')).toBeNull();
    expect((await foreign.json() as { error: string }).error).toBe('cross_site_request');

    const nullOrigin = await login({ 'content-type': 'application/json', origin: 'null' });
    expect(nullOrigin.status).toBe(403);

    // A cross-site form without Origin (an old browser) can only send text/plain, urlencoded or multipart bodies.
    const form = await login({ 'content-type': 'text/plain' });
    expect(form.status).toBe(415);
    expect(form.headers.get('set-cookie')).toBeNull();

    // A browser always says where the request comes from: without Origin it is refused.
    expect((await login({ 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' })).status).toBe(403);
    expect((await login({ 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' })).status).toBe(403);

    const sameOrigin = await login({ 'content-type': 'application/json', origin: environment.baseUrl!, 'sec-fetch-site': 'same-origin' });
    expect(sameOrigin.status).toBe(200);
    expect(sameOrigin.headers.get('set-cookie')).toContain('mentat');

    const cli = await login({ 'content-type': 'application/json; charset=utf-8' });
    expect(cli.status).toBe(200);
  });

  it('refuses a command with a session cookie from another origin or with a non-JSON body', async () => {
    const body = JSON.stringify({ commandId: newCommandId(), topic: 'Da un altro sito', goal: { expectedKnowledge: 'Sapere', expectedCapabilities: 'Fare' } });
    const foreign = await fetch(`${environment.baseUrl}/api/projects`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: 'https://attacker.example' }, body,
    });
    expect(foreign.status).toBe(403);
    const form = await fetch(`${environment.baseUrl}/api/projects`, { method: 'POST', headers: { cookie, 'content-type': 'text/plain' }, body });
    expect(form.status).toBe(415);
    const listed = await fetch(`${environment.baseUrl}/api/projects`, { headers: { cookie } });
    expect((await listed.json() as unknown[]).length).toBe(0);

    const own = await fetch(`${environment.baseUrl}/api/projects`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', origin: environment.baseUrl! }, body,
    });
    expect(own.status).toBe(202);
  });
});

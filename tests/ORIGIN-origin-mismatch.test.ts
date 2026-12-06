// ORIGIN: behind a proxy that does not keep `Host` the login answered a bare 403 and nothing said why. The server now tells the login and
// bootstrap pages which origins it accepts for the request it received, names both addresses when it refuses one, and `mentat status`
// says where the expected origin comes from. The check itself is unchanged: only `Host` and `MENTAT_PUBLIC_URL` count, never a forwarded
// header.
import { request as httpRequest } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const email = 'origin@example.test';
const password = 'an-origin-check-password';

interface Answer { readonly status: number; readonly body: Record<string, unknown>; readonly setCookie: string[] | undefined }

/** A request with the headers a proxy would forward, `Host` included (which `fetch` does not let a caller set). */
function send(environment: TestEnvironment, method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: string): Promise<Answer> {
  const target = new URL(path, environment.baseUrl!);
  const { promise, resolve, reject } = Promise.withResolvers<Answer>();
  const outgoing = httpRequest(target, { method, headers: { ...headers, ...(body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) }) } }, (response) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => resolve({
      status: response.statusCode ?? 0,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>,
      setCookie: response.headers['set-cookie'],
    }));
    response.on('error', reject);
  });
  outgoing.on('error', reject);
  outgoing.end(body);
  return promise;
}

const login = (environment: TestEnvironment, headers: Record<string, string>) => send(environment, 'POST', '/api/auth/login',
  { 'content-type': 'application/json', 'sec-fetch-site': 'same-origin', ...headers }, JSON.stringify({ identifier: email, password }));

async function bootstrap(environment: TestEnvironment): Promise<void> {
  await new MentatClient({ baseUrl: environment.baseUrl! }).bootstrap({ code: await createBootstrapCode(environment), email, password, birthYear: 1990 });
}

// The harness sets MENTAT_PUBLIC_URL to the empty string for web, worker and CLI: the product must read it as unset.
describe('without MENTAT_PUBLIC_URL, behind a proxy that drops the port from Host', () => {
  let environment: TestEnvironment;
  let browserOrigin: string;
  let serverHost: string;

  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false });
    browserOrigin = environment.baseUrl!;
    serverHost = new URL(browserOrigin).host;
    await bootstrap(environment);
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
  });

  it('tells the login and bootstrap pages the origins the server computes from the Host it received, never from a forwarded header', async () => {
    const direct = await send(environment, 'GET', '/api/auth/config', { host: serverHost });
    expect(direct.status).toBe(200);
    expect(direct.body.origin).toEqual({ accepted: [browserOrigin, browserOrigin.replace('http:', 'https:')], publicUrl: null });

    // nginx `proxy_set_header Host $host` drops the port; the forwarded headers carry the address in the browser but are not trusted.
    const proxied = await send(environment, 'GET', '/api/auth/config', {
      host: '127.0.0.1', 'x-forwarded-host': serverHost, forwarded: `host="${serverHost}";proto=http`,
    });
    expect(proxied.body.origin).toEqual({ accepted: ['http://127.0.0.1', 'https://127.0.0.1'], publicUrl: null });
  });

  it('refuses that login naming both addresses and the remedy, and accepts it when Host is the address in the browser', async () => {
    const refused = await login(environment, { host: '127.0.0.1', origin: browserOrigin });
    expect(refused.status).toBe(403);
    expect(refused.setCookie).toBeUndefined();
    expect(refused.body.error).toBe('cross_site_request');
    const message = String(refused.body.message);
    expect(message).toContain(`comes from ${browserOrigin}`);
    expect(message).toContain('http://127.0.0.1 or https://127.0.0.1');
    expect(message).toContain('MENTAT_PUBLIC_URL');
    expect(message).toContain('Host');
    // Exactly the error contract of every refusal: the SDK reads it as an error with its message.
    expect(Object.keys(refused.body).sort()).toEqual(['error', 'message']);

    // A forwarded header does not make it the instance's address.
    expect((await login(environment, { host: '127.0.0.1', origin: browserOrigin, 'x-forwarded-host': serverHost })).status).toBe(403);

    // A browser origin that is not an address is named as such, not echoed.
    const junk = await login(environment, { host: serverHost, origin: 'null' });
    expect(junk.status).toBe(403);
    expect(String(junk.body.message)).toContain('not an HTTP(S) address');

    const accepted = await login(environment, { host: serverHost, origin: browserOrigin });
    expect(accepted.status).toBe(200);
  });

  it('mentat status says the expected origin comes from the request', async () => {
    const words = await environment.runCli(['status']);
    expect(words).toContain('Origine attesa dal server: quella della richiesta');
    expect(words).toContain('MENTAT_PUBLIC_URL non è impostato');
  }, 60_000);
});

describe('with MENTAT_PUBLIC_URL, behind a proxy that drops the port from Host', () => {
  const publicUrl = 'https://mentat.example.org:8443/mentat';
  const publicOrigin = 'https://mentat.example.org:8443';
  let environment: TestEnvironment;

  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false, publicUrl });
    await bootstrap(environment);
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
  });

  it('accepts the origin of MENTAT_PUBLIC_URL and says it is the source; another origin is refused naming it', async () => {
    const proxied = await send(environment, 'GET', '/api/auth/config', { host: 'mentat.example.org' });
    expect(proxied.body.origin).toEqual({ accepted: [publicOrigin, 'http://mentat.example.org', 'https://mentat.example.org'], publicUrl: publicOrigin });

    expect((await login(environment, { host: 'mentat.example.org', origin: publicOrigin })).status).toBe(200);

    const refused = await login(environment, { host: 'mentat.example.org', origin: 'https://mentat.example.org:9443' });
    expect(refused.status).toBe(403);
    expect(String(refused.body.message)).toContain(`comes from https://mentat.example.org:9443, but this instance's address is ${publicOrigin} or http://mentat.example.org or https://mentat.example.org`);
  });

  it('mentat status shows the origin of MENTAT_PUBLIC_URL as the expected one', async () => {
    const words = await environment.runCli(['status']);
    expect(words).toContain(`Origine attesa dal server: ${publicOrigin} (da MENTAT_PUBLIC_URL)`);
  }, 60_000);
});

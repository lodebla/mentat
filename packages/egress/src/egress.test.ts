import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { connect } from 'node:tls';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { approveUrl, egressGet, egressRequest, EgressError, type Dialer, type EgressErrorCode, type HostPolicy, type Resolver } from './egress';

/**
 * Boundary substitutes only: a scripted DNS and a dialer that carries the connection
 * for an already verified public IP to a local TLS origin. The address checks under
 * test run unmodified on what the DNS answers.
 */
const PUBLIC_A = '93.184.216.34';
const PUBLIC_B = '151.101.1.69';
const allowAll: HostPolicy = () => ({ allow: true });

let server: Server;
let certificate: string;
let records: Record<string, readonly string[]>;
let lookups: string[];
let dials: Array<{ address: string; port: number; servername: string }>;
let requests: Array<{ method: string | undefined; host: string | undefined; url: string | undefined; headers: Record<string, unknown>; body: Buffer }> = [];
/** `drop`: how many requests to the route are read and then cut without an answer, before it answers. */
let routes: Record<string, { status: number; location?: string; body?: string; drop?: number }> = {};

const resolver: Resolver = async (hostname) => {
  lookups.push(hostname);
  const found = records[hostname];
  if (!found) throw new Error(`ENOTFOUND ${hostname}`);
  return found;
};

const dialer: Dialer = (target) => {
  dials.push(target);
  return connect({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, servername: target.servername, ca: certificate });
};

async function refusal(run: Promise<unknown>): Promise<EgressError> {
  const outcome = await run.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(outcome instanceof EgressError)) throw new Error(`Expected an EgressError, got ${String(outcome)}`);
  return outcome;
}

beforeAll(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mentat-egress-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=data.example.test',
      '-addext', 'subjectAltName=DNS:data.example.test,DNS:mirror.example.test,DNS:mixed.example.test',
      '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    ], { stdio: 'ignore' });
    certificate = readFileSync(join(directory, 'cert.pem'), 'utf8');
    server = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        requests.push({ method: request.method, host: request.headers.host, url: request.url, headers: { ...request.headers }, body: Buffer.concat(chunks) });
        const route = routes[`${request.headers.host}${request.url}`];
        if (!route) {
          response.writeHead(404).end();
          return;
        }
        if (route.drop) {
          route.drop -= 1;
          request.socket.destroy();
          return;
        }
        response.writeHead(route.status, route.location === undefined ? {} : { location: route.location }).end(route.body ?? '');
      })();
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  records = { 'data.example.test': [PUBLIC_A], 'mirror.example.test': [PUBLIC_B] };
  lookups = [];
  dials = [];
  requests = [];
  routes = {};
});

describe('approveUrl', () => {
  it.each<[string, EgressErrorCode]>([
    ['not a url', 'invalid_url'],
    ['http://data.example.test/x.csv', 'scheme_not_https'],
    ['ftp://data.example.test/x.csv', 'scheme_not_https'],
    ['https://user:secret@data.example.test/x.csv', 'credentials_in_url'],
    ['https://data.example.test:8443/x.csv', 'port_not_allowed'],
    ['https://missing.example.test/x.csv', 'dns_failed'],
  ])('refuses %s with %s', async (address, code) => {
    expect((await refusal(approveUrl(address, { hostPolicy: allowAll, resolver }))).code).toBe(code);
  });

  it.each([
    'https://127.0.0.1/',
    'https://2130706433/',
    'https://0x7f000001/',
    'https://0x7f.0.0.1/',
    'https://0177.0.0.1/',
    'https://017700000001/',
    'https://127.1/',
    'https://10.1/',
    'https://0xA9FEA9FE/',
    'https://[::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://[::ffff:7f00:1]/',
    'https://[64:ff9b::7f00:1]/',
    'https://[2002:c0a8:101::1]/',
    'https://[fd00::1]/',
  ])('normalises the IP literal in %s before refusing it', async (address) => {
    expect((await refusal(approveUrl(address, { hostPolicy: allowAll, resolver }))).code).toBe('address_blocked');
    expect(lookups).toEqual([]);
  });

  it('accepts a public IP literal without consulting the DNS', async () => {
    const approved = await approveUrl('https://0x5db8d822/data.csv', { hostPolicy: allowAll, resolver });
    expect(approved.addresses).toEqual([PUBLIC_A]);
    expect(lookups).toEqual([]);
  });

  it('refuses a host when any single A or AAAA record is blocked', async () => {
    records['mixed.example.test'] = [PUBLIC_A, '2606:4700:4700::1111', '10.0.0.7'];
    expect((await refusal(approveUrl('https://mixed.example.test/', { hostPolicy: allowAll, resolver }))).code).toBe('address_blocked');
    records['mixed.example.test'] = [PUBLIC_A, '::ffff:192.168.1.1'];
    expect((await refusal(approveUrl('https://mixed.example.test/', { hostPolicy: allowAll, resolver }))).code).toBe('address_blocked');
    records['mixed.example.test'] = [PUBLIC_A, '2606:4700:4700::1111'];
    const approved = await approveUrl('https://mixed.example.test/', { hostPolicy: allowAll, resolver });
    expect(approved.addresses).toEqual([PUBLIC_A, '2606:4700:4700:0:0:0:0:1111']);
  });

  it('applies the consumer host policy before any resolution', async () => {
    const onlyData: HostPolicy = (url) => (url.hostname === 'data.example.test' ? { allow: true } : { allow: false, reason: 'Site not in the allowlist.' });
    const refused = await refusal(approveUrl('https://mirror.example.test/', { hostPolicy: onlyData, resolver }));
    expect(refused).toMatchObject({ code: 'host_not_allowed', message: 'Site not in the allowlist.' });
    expect(lookups).toEqual([]);
  });

  it('lets a consumer authorise a specific internal host and port without opening the others', async () => {
    records['forge.lan.test'] = ['10.0.0.5'];
    records['other.lan.test'] = ['10.0.0.6'];
    const gitPolicy: HostPolicy = (url) => ({ allow: true, allowNonPublicAddresses: url.host === 'forge.lan.test:3000' });
    const options = { hostPolicy: gitPolicy, resolver, allowedPorts: [443, 3000] };
    expect((await approveUrl('https://forge.lan.test:3000/team/repo.git', options)).addresses).toEqual(['10.0.0.5']);
    expect((await refusal(approveUrl('https://other.lan.test/team/repo.git', options))).code).toBe('address_blocked');
  });
});

describe('egressGet', () => {
  it('connects to the verified IP with TLS on the host name and resolves only once', async () => {
    routes['data.example.test/series.csv?year=2024'] = { status: 200, body: 'a,b\n1,2\n' };
    const response = await egressGet('https://data.example.test/series.csv?year=2024', {
      hostPolicy: allowAll,
      resolver,
      dialer,
      headers: () => ({ Accept: 'text/csv', Cookie: 'session=1', Referer: 'https://mentat.test/learner/42' }),
    });
    expect(response.status).toBe(200);
    expect(await text(response.body)).toBe('a,b\n1,2\n');
    expect(response.hops).toEqual([{ url: 'https://data.example.test/series.csv?year=2024', address: PUBLIC_A }]);
    expect(dials).toEqual([{ address: PUBLIC_A, port: 443, servername: 'data.example.test' }]);
    expect(lookups).toEqual(['data.example.test']);
    expect(requests[0]?.headers).toMatchObject({ host: 'data.example.test', 'user-agent': 'Mentat', accept: 'text/csv' });
    expect(requests[0]?.headers).not.toHaveProperty('cookie');
    expect(requests[0]?.headers).not.toHaveProperty('referer');
  });
  it('sends an explicitly requested POST body through the verified connection', async () => {
    routes['data.example.test/upload-pack'] = { status: 200, body: 'pack response' };
    const response = await egressRequest('https://data.example.test/upload-pack', {
      hostPolicy: allowAll,
      resolver,
      dialer,
      method: 'POST',
      body: Buffer.from('want 1234'),
      headers: () => ({ 'content-type': 'application/x-git-upload-pack-request' }),
    });
    expect(response.status).toBe(200);
    expect(await text(response.body)).toBe('pack response');
    expect(requests[0]).toMatchObject({
      method: 'POST',
      url: '/upload-pack',
      headers: { host: 'data.example.test', 'content-type': 'application/x-git-upload-pack-request' },
      body: Buffer.from('want 1234'),
    });
    expect(lookups).toEqual(['data.example.test']);
    expect(dials.map((dial) => dial.address)).toEqual([PUBLIC_A]);
  });

  it('refuses an origin whose certificate does not match the requested name', async () => {
    records['unlisted.example.test'] = [PUBLIC_A];
    const refused = await refusal(egressGet('https://unlisted.example.test/', { hostPolicy: allowAll, resolver, dialer }));
    expect(refused.code).toBe('connect_failed');
    expect(requests).toEqual([]);
  });

  it('repeats the full check and the consumer policy on every redirect, also across hosts', async () => {
    routes['data.example.test/a'] = { status: 302, location: '/b' };
    routes['data.example.test/b'] = { status: 307, location: 'https://mirror.example.test/c' };
    routes['mirror.example.test/c'] = { status: 200, body: 'done' };
    const seen: Array<{ url: string; hop: number; previous: string | undefined }> = [];
    const response = await egressGet('https://data.example.test/a', {
      hostPolicy: (url, context) => {
        seen.push({ url: url.href, hop: context.hop, previous: context.previous?.href });
        return { allow: true };
      },
      resolver,
      dialer,
      headers: (url): Record<string, string> => (url.host === 'data.example.test' ? { authorization: 'Bearer origin-bound' } : {}),
    });
    expect(await text(response.body)).toBe('done');
    expect(response.finalUrl).toBe('https://mirror.example.test/c');
    expect(seen).toEqual([
      { url: 'https://data.example.test/a', hop: 0, previous: undefined },
      { url: 'https://data.example.test/b', hop: 1, previous: 'https://data.example.test/a' },
      { url: 'https://mirror.example.test/c', hop: 2, previous: 'https://data.example.test/b' },
    ]);
    expect(lookups).toEqual(['data.example.test', 'data.example.test', 'mirror.example.test']);
    expect(dials.map((dial) => dial.address)).toEqual([PUBLIC_A, PUBLIC_A, PUBLIC_B]);
    expect(requests.map((request) => request.headers.authorization)).toEqual(['Bearer origin-bound', 'Bearer origin-bound', undefined]);
  });

  it.each([
    ['an internal IP literal', 'https://169.254.169.254/latest/meta-data'],
    ['an obfuscated internal literal', 'https://0x7f000001/admin'],
    ['a host that resolves to an internal address', 'https://rebound.example.test/'],
  ])('refuses a redirect to %s without contacting it', async (_label, location) => {
    records['rebound.example.test'] = [PUBLIC_A, '192.168.0.10'];
    routes['data.example.test/a'] = { status: 301, location };
    const refused = await refusal(egressGet('https://data.example.test/a', { hostPolicy: allowAll, resolver, dialer }));
    expect(refused.code).toBe('address_blocked');
    expect(dials).toHaveLength(1);
  });

  it('refuses a downgrade to http and reports where the origin pointed', async () => {
    routes['data.example.test/a'] = { status: 302, location: 'http://data.example.test/a' };
    const refused = await refusal(egressGet('https://data.example.test/a', { hostPolicy: allowAll, resolver, dialer }));
    expect(refused).toMatchObject({ code: 'insecure_redirect', location: 'http://data.example.test/a' });
    expect(dials).toHaveLength(1);
  });

  it('lets a consumer policy stop a redirect to another host, exposing the new address', async () => {
    routes['data.example.test/repo.git'] = { status: 301, location: 'https://mirror.example.test/moved.git' };
    const sameHostOnly: HostPolicy = (url, context) =>
      context.previous && context.previous.host !== url.host ? { allow: false, reason: 'moved' } : { allow: true };
    const refused = await refusal(egressGet('https://data.example.test/repo.git', { hostPolicy: sameHostOnly, resolver, dialer }));
    expect(refused).toMatchObject({
      code: 'host_not_allowed',
      url: 'https://mirror.example.test/moved.git',
      location: 'https://mirror.example.test/moved.git',
    });
    expect(requests).toHaveLength(1);
  });

  it('follows three redirects and refuses the fourth', async () => {
    routes['data.example.test/0'] = { status: 302, location: '/1' };
    routes['data.example.test/1'] = { status: 302, location: '/2' };
    routes['data.example.test/2'] = { status: 302, location: '/3' };
    routes['data.example.test/3'] = { status: 200, body: 'third' };
    const response = await egressGet('https://data.example.test/0', { hostPolicy: allowAll, resolver, dialer });
    expect(await text(response.body)).toBe('third');
    expect(response.hops).toHaveLength(4);

    routes['data.example.test/3'] = { status: 302, location: '/4' };
    routes['data.example.test/4'] = { status: 200, body: 'fourth' };
    requests = [];
    const refused = await refusal(egressGet('https://data.example.test/0', { hostPolicy: allowAll, resolver, dialer }));
    expect(refused.code).toBe('too_many_redirects');
    expect(requests.map((request) => request.url)).toEqual(['/0', '/1', '/2', '/3']);
  });

  it('refuses a redirect without a target', async () => {
    routes['data.example.test/a'] = { status: 302 };
    expect((await refusal(egressGet('https://data.example.test/a', { hostPolicy: allowAll, resolver, dialer }))).code).toBe('invalid_redirect');
  });

  it('does not open a TLS connection if the deadline elapsed while resolving the host', async () => {
    const controller = new AbortController();
    const slow: Resolver = async () => {
      controller.abort();
      return [PUBLIC_A, PUBLIC_B];
    };
    const error = await refusal(egressGet('https://data.example.test/a', { hostPolicy: allowAll, resolver: slow, dialer, signal: controller.signal }));
    expect(error.code).toBe('aborted');
    expect(dials).toEqual([]);
  });

  it('stops when the consumer aborts', async () => {
    const controller = new AbortController();
    controller.abort();
    routes['data.example.test/a'] = { status: 200, body: 'late' };
    const refused = await refusal(egressGet('https://data.example.test/a', { hostPolicy: allowAll, resolver, dialer, signal: controller.signal }));
    expect(refused.code).toBe('aborted');
  });
});

// FIX2V08: a request that is not idempotent (a push notification) is never repeated on another address of the host once a connection
// carried it; the next address is tried only when no connection was established. Idempotent GETs keep trying every address.
describe('address fallback', () => {
  const unreachable = () => connect({ host: '127.0.0.1', port: 1 });
  const refusingFirst: Dialer = (target) => {
    if (target.address !== PUBLIC_A) return dialer(target);
    dials.push(target);
    return unreachable();
  };

  it('never repeats a POST on another address once a connection carried it, and says the request may have been sent', async () => {
    records['data.example.test'] = [PUBLIC_A, PUBLIC_B];
    routes['data.example.test/push'] = { status: 201, drop: 1 };
    const refused = await refusal(egressRequest('https://data.example.test/push', {
      hostPolicy: allowAll, resolver, dialer, method: 'POST', body: Buffer.from('notification'), addressFallback: 'before_connection',
    }));
    expect(refused.code).toBe('connect_failed');
    expect(refused.connected).toBe(true);
    expect(requests.map(({ body }) => body.toString())).toEqual(['notification']);
    expect(dials.map(({ address }) => address)).toEqual([PUBLIC_A]);
  });

  it('tries the next address of a POST when the connection could not be established', async () => {
    records['data.example.test'] = [PUBLIC_A, PUBLIC_B];
    routes['data.example.test/push'] = { status: 201 };
    const response = await egressRequest('https://data.example.test/push', {
      hostPolicy: allowAll, resolver, dialer: refusingFirst, method: 'POST', body: Buffer.from('notification'), addressFallback: 'before_connection',
    });
    expect(response.status).toBe(201);
    expect(dials.map(({ address }) => address)).toEqual([PUBLIC_A, PUBLIC_B]);
    expect(requests).toHaveLength(1);
  });

  it('reports a request that reached no address as never connected', async () => {
    records['data.example.test'] = [PUBLIC_A];
    const refused = await refusal(egressRequest('https://data.example.test/push', {
      hostPolicy: allowAll, resolver, dialer: refusingFirst, method: 'POST', body: Buffer.from('notification'), addressFallback: 'before_connection',
    }));
    expect(refused.code).toBe('connect_failed');
    expect(refused.connected).toBe(false);
    expect(requests).toEqual([]);
  });

  it('by default repeats an idempotent GET on the next address after any failure', async () => {
    records['data.example.test'] = [PUBLIC_A, PUBLIC_B];
    routes['data.example.test/series.csv'] = { status: 200, body: 'a\n1\n', drop: 1 };
    const response = await egressGet('https://data.example.test/series.csv', { hostPolicy: allowAll, resolver, dialer });
    expect(await text(response.body)).toBe('a\n1\n');
    expect(dials.map(({ address }) => address)).toEqual([PUBLIC_A, PUBLIC_B]);
    expect(requests).toHaveLength(2);
  });
});

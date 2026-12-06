import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Dialer, Resolver } from '@mentat/egress';
import { startGitBridge } from './repository-import';

/**
 * Boundary substitutes only: a scripted public DNS answer and a dialer carrying the verified
 * connection to a local TLS origin, because the worker cannot listen on port 443 here.
 * The bridge, its host policy and the configured intranet allowlist run unmodified.
 */
const PUBLIC_ADDRESS = '93.184.216.34';
const resolver: Resolver = async (hostname) => {
  if (hostname !== 'forge.example.test') throw new Error(`ENOTFOUND ${hostname}`);
  return [PUBLIC_ADDRESS];
};

let server: Server;
let certificate: string;
const dialer: Dialer = (target) => connect({
  host: '127.0.0.1', port: (server.address() as AddressInfo).port, servername: target.servername, ca: certificate,
});

beforeAll(async () => {
  const directory = mkdtempSync(join(tmpdir(), 'mentat-intranet-privacy-'));
  try {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=forge.example.test',
      '-addext', 'subjectAltName=DNS:forge.example.test',
      '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
    ], { stdio: 'ignore' });
    certificate = readFileSync(join(directory, 'cert.pem'), 'utf8');
    server = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
      if (request.headers.host === 'forge.example.test' && request.url?.startsWith('/repo.git/')) {
        // The public origin on 443 redirects to the same host name on the intranet port.
        response.writeHead(302, { location: `https://forge.example.test:8443/private.git${request.url?.replace(/^\/repo\.git/, '') ?? ''}` }).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' }).end('0000');
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  server.close(() => closed.resolve());
  await closed.promise;
});

async function reachedIntranet(repositoryUrl: string): Promise<boolean> {
  const previous = process.env.MENTAT_GIT_INTERNAL_HOSTS;
  process.env.MENTAT_GIT_INTERNAL_HOSTS = 'forge.example.test:8443';
  try {
    const bridge = await startGitBridge(repositoryUrl, undefined, undefined, undefined, { resolver, dialer });
    try {
      const response = await fetch(`${bridge.url}info/refs?service=git-upload-pack`, { headers: { authorization: bridge.authorization } });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
      expect(bridge.failure()).toBeUndefined();
      return bridge.reachedInternalHost();
    } finally {
      await bridge.close();
    }
  } finally {
    if (previous === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
    else process.env.MENTAT_GIT_INTERNAL_HOSTS = previous;
  }
}

describe('Git bridge intranet classification', () => {
  it('marks a public URL that redirects to an allowlisted intranet port as private', async () => {
    expect(await reachedIntranet('https://forge.example.test/repo.git')).toBe(true);
  });

  it('does not mark a public origin that never reaches an intranet host', async () => {
    expect(await reachedIntranet('https://forge.example.test/public.git')).toBe(false);
  });
});

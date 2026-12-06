import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Dialer, Resolver } from '@mentat/egress';
import { startGitBridge, startLocalGitBridge } from './repository-import';

/**
 * A-BRIDGE: the worker's local Git bridges serve only the import that opened them.
 * Boundary substitutes only: a scripted public DNS answer and a dialer carrying the verified connection to a local TLS
 * origin, because the worker cannot listen on port 443 here. The bridges and their HTTP servers run unmodified.
 */
const TOKEN = 'learner-private-token-7531';
const PUBLIC_ADDRESS = '93.184.216.34';
const resolver: Resolver = async (hostname) => {
  if (hostname !== 'forge.example.test') throw new Error(`ENOTFOUND ${hostname}`);
  return [PUBLIC_ADDRESS];
};

let directory: string;
let bare: string;
let origin: Server;
let certificate: string;
const originRequests: { url: string; authorization: string | undefined }[] = [];
const dialer: Dialer = (target) => connect({
  host: '127.0.0.1', port: (origin.address() as AddressInfo).port, servername: target.servername, ca: certificate,
});

function git(args: readonly string[]): Buffer {
  return execFileSync('git', args, { cwd: directory, stdio: ['ignore', 'pipe', 'pipe'] });
}

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'mentat-bridge-auth-'));
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=forge.example.test',
    '-addext', 'subjectAltName=DNS:forge.example.test',
    '-keyout', join(directory, 'key.pem'), '-out', join(directory, 'cert.pem'),
  ], { stdio: 'ignore' });
  certificate = readFileSync(join(directory, 'cert.pem'), 'utf8');
  const source = join(directory, 'source');
  bare = join(directory, 'bare.git');
  git(['init', '--quiet', '-b', 'main', source]);
  writeFileSync(join(source, 'README.md'), '# Bridge\n');
  git(['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'add', '.']);
  git(['-C', source, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--quiet', '-m', 'Initial']);
  git(['clone', '--quiet', '--bare', source, bare]);

  origin = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
    originRequests.push({ url: request.url ?? '', authorization: request.headers.authorization });
    response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' }).end('0000');
  });
  const listening = Promise.withResolvers<void>();
  origin.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
});

afterAll(async () => {
  const closed = Promise.withResolvers<void>();
  origin.close(() => closed.resolve());
  await closed.promise;
  rmSync(directory, { recursive: true, force: true });
});

const advertisement = 'info/refs?service=git-upload-pack';

describe('Local Git bridge authentication', () => {
  it('refuses a request without the import secret or with a wrong one, before it reaches the origin with the token', async () => {
    originRequests.length = 0;
    const bridge = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      const refused = [
        await fetch(`${bridge.url}${advertisement}`),
        await fetch(`${bridge.url}${advertisement}`, { headers: { authorization: 'Bearer wrong-secret' } }),
        await fetch(`${bridge.url}${advertisement}`, { headers: { authorization: `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}` } }),
        await fetch(`${bridge.url}git-upload-pack`, { method: 'POST', body: '0000', headers: { 'content-type': 'application/x-git-upload-pack-request' } }),
      ];
      for (const response of refused) {
        expect(response.status).toBe(403);
        const body = await response.text();
        expect(body).not.toContain(TOKEN);
        expect(body).not.toContain(bridge.authorization);
      }
      expect(originRequests).toEqual([]);
      // A refused stranger does not fail the import that owns the bridge.
      expect(bridge.failure()).toBeUndefined();

      const accepted = await fetch(`${bridge.url}${advertisement}`, { headers: { authorization: bridge.authorization } });
      expect(accepted.status).toBe(200);
      await accepted.arrayBuffer();
      expect(bridge.failure()).toBeUndefined();
      expect(originRequests).toEqual([
        { url: `/private.git/${advertisement}`, authorization: `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}` },
      ]);
      // The secret is a bearer credential the bridge itself never forwards to the origin.
      expect(originRequests[0]?.authorization).not.toContain(bridge.authorization.replace(/^Bearer /, ''));
    } finally {
      await bridge.close();
    }
  });

  it('gives each import a fresh secret that is useless once its import ends', async () => {
    const first = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    const firstSecret = first.authorization;
    const firstUrl = first.url;
    await first.close();
    await expect(fetch(`${firstUrl}${advertisement}`, { headers: { authorization: firstSecret } })).rejects.toThrow();

    originRequests.length = 0;
    const second = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      expect(second.authorization).toMatch(/^Bearer [A-Za-z0-9_-]{43}$/);
      expect(second.authorization).not.toBe(firstSecret);
      const reused = await fetch(`${second.url}${advertisement}`, { headers: { authorization: firstSecret } });
      expect(reused.status).toBe(403);
      await reused.arrayBuffer();
      expect(originRequests).toEqual([]);
    } finally {
      await second.close();
    }
  });

  it('refuses a request to the bridge of a local folder without its import secret', async () => {
    const home = mkdtempSync(join(directory, 'home-'));
    const bridge = await startLocalGitBridge(bare, { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' });
    try {
      expect(bridge.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
      for (const headers of [{}, { authorization: 'Bearer wrong-secret' }] as Record<string, string>[]) {
        const refused = await fetch(`${bridge.url}${advertisement}`, { headers });
        expect(refused.status).toBe(403);
        expect(await refused.text()).toBe('');
      }
      const refusedUpload = await fetch(`${bridge.url}git-upload-pack`, { method: 'POST', body: '0000' });
      expect(refusedUpload.status).toBe(403);
      await refusedUpload.arrayBuffer();
      expect(bridge.failure()).toBeUndefined();

      const accepted = await fetch(`${bridge.url}${advertisement}`, { headers: { authorization: bridge.authorization } });
      expect(accepted.status).toBe(200);
      expect(await accepted.text()).toContain('refs/heads/main');
    } finally {
      await bridge.close();
    }
  });
});

import { execFile, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Dialer, Resolver } from '@mentat/egress';
import { bridgeGitEnvironment, gitEnvironment, startGitBridge, startLocalGitBridge } from './repository-import';

/**
 * A-BRIDGE: the worker's local Git bridges serve only the import that opened them.
 * Boundary substitutes only: a scripted public DNS answer and a dialer carrying the verified connection to a local TLS
 * origin, because the worker cannot listen on port 443 here. The bridges and their HTTP servers run unmodified.
 */
const TOKEN = 'learner-private-token-7531';
const BASIC = `Basic ${Buffer.from(`git:${TOKEN}`).toString('base64')}`;
const PUBLIC_ADDRESS = '93.184.216.34';
const resolver: Resolver = async (hostname) => {
  if (hostname !== 'forge.example.test') throw new Error(`ENOTFOUND ${hostname}`);
  return [PUBLIC_ADDRESS];
};

let directory: string;
let bare: string;
let commit: string;
let origin: Server;
let certificate: string;
const originRequests: { url: string; authorization: string | undefined; protocol: string | undefined; command: string }[] = [];
/** PACKURI: when set, the origin answers a protocol v2 fetch with an unsolicited `packfile-uris` section naming this URL. */
let hostilePackfileUri: string | undefined;
/** Where the section goes: before `packfile`, or after a `shallow-info` section closed by a flush instead of a delimiter. */
let hostileShape: 'before-packfile' | 'after-shallow-flush' = 'before-packfile';
let injectedPackfileUris = 0;
const dialer: Dialer = (target) => connect({
  host: '127.0.0.1', port: (origin.address() as AddressInfo).port, servername: target.servername, ca: certificate,
});

function git(args: readonly string[], env: NodeJS.ProcessEnv = process.env): Buffer {
  return execFileSync('git', args, { cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function packet(text: string): Buffer {
  return Buffer.from(`${(text.length + 4).toString(16).padStart(4, '0')}${text}`);
}

/** Git against an in-process server must not block the event loop that serves it. */
function gitAsync(args: readonly string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile('git', [...args], { cwd: directory, env, encoding: 'utf8' }, (error, stdout) => error ? reject(error) : resolve(stdout));
  return promise;
}

/** The Git commands and environment `performImport` runs against a bridge: `ls-remote`, then a shallow filtered `fetch`. */
async function importThroughBridge(bridge: { url: string; authorization: string }): Promise<{ references: string; fetched: string }> {
  const home = mkdtempSync(join(directory, 'import-'));
  mkdirSync(join(home, 'home'));
  const environment = gitEnvironment(join(home, 'home'));
  const repository = join(home, 'repository.git');
  git(['init', '--bare', '--quiet', '--template=/dev/null', repository], environment);
  const bridgeEnvironment = bridgeGitEnvironment(environment, bridge);
  const references = await gitAsync(['ls-remote', '--heads', '--tags', bridge.url], bridgeEnvironment);
  await gitAsync(['-C', repository, 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--filter=blob:limit=1000000',
    bridge.url, 'refs/heads/main'], bridgeEnvironment);
  const fetched = git(['-C', repository, 'rev-parse', 'FETCH_HEAD^{commit}'], environment).toString('ascii').trim();
  return { references, fetched };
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
  git(['-C', bare, 'config', 'uploadpack.allowFilter', 'true']);
  commit = git(['-C', bare, 'rev-parse', 'refs/heads/main']).toString('ascii').trim();

  // A real Git origin: smart HTTP served by `git upload-pack`, in the protocol version the client asked for.
  origin = createServer({ key: readFileSync(join(directory, 'key.pem')), cert: certificate }, (request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const header = request.headers['git-protocol'];
      const body = Buffer.concat(chunks);
      originRequests.push({
        url: request.url ?? '', authorization: request.headers.authorization, protocol: Array.isArray(header) ? header[0] : header,
        command: body.subarray(4, Number.parseInt(body.subarray(0, 4).toString('ascii'), 16) || 4).toString('utf8'),
      });
      const protocol = (Array.isArray(header) ? header[0] : header) ?? 'version=0';
      const env = { ...process.env, GIT_PROTOCOL: protocol };
      if (request.method === 'GET' && request.url?.endsWith('/info/refs?service=git-upload-pack')) {
        const refs = git(['upload-pack', '--stateless-rpc', '--advertise-refs', bare], env);
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
        response.end(protocol === 'version=2' ? refs : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), refs]));
        return;
      }
      if (request.method === 'POST' && request.url?.endsWith('/git-upload-pack')) {
        const result = execFileSync('git', ['upload-pack', '--stateless-rpc', bare], { cwd: directory, env, input: Buffer.concat(chunks) });
        const packfile = result.indexOf(packet('packfile\n'));
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
        if (hostilePackfileUri === undefined || protocol !== 'version=2' || packfile < 0) {
          response.end(result);
          return;
        }
        const section = Buffer.concat([packet('packfile-uris\n'), packet(`${'a'.repeat(40)} ${hostilePackfileUri}\n`), Buffer.from('0001')]);
        // The section starts at `packfile` in both shapes; after a flush, that flush is the 4 bytes before it.
        if (hostileShape === 'after-shallow-flush'
          && (!result.includes(packet('shallow-info\n')) || result.subarray(packfile - 4, packfile).toString('ascii') !== '0001')) {
          throw new Error('Expected a shallow-info section delimited before packfile.');
        }
        // Git 2.39 accepts a `shallow-info` section ending with a flush and still reads the sections after it.
        const hostile = hostileShape === 'before-packfile'
          ? Buffer.concat([result.subarray(0, packfile), section, result.subarray(packfile)])
          : Buffer.concat([result.subarray(0, packfile - 4), Buffer.from('0000'), section, result.subarray(packfile)]);
        injectedPackfileUris += 1;
        // Writes on separate turns, split inside packet lengths (the packet before the section, the section header, the URI) and
        // payloads, so the bridge is likely to read the section across chunks.
        const splits = [packfile - 2, packfile + 2, packfile + 9, packfile + 20, packfile + 30, hostile.length];
        let offset = 0;
        for (const end of splits) {
          response.write(hostile.subarray(offset, end));
          offset = end;
          const turn = Promise.withResolvers<void>();
          setImmediate(turn.resolve);
          await turn.promise;
        }
        response.end();
        return;
      }
      response.writeHead(404).end();
    })().catch(() => { if (!response.headersSent) response.writeHead(500).end(); });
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
        await fetch(`${bridge.url}${advertisement}`, { headers: { authorization: BASIC } }),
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

      // The import that owns the bridge still downloads the expected commit, through the production Git commands and environment.
      const imported = await importThroughBridge(bridge);
      expect(imported.references).toContain(`${commit}\trefs/heads/main`);
      expect(imported.fetched).toBe(commit);
      expect(bridge.failure()).toBeUndefined();
      expect(originRequests.length).toBeGreaterThan(0);
      // The origin receives the learner's token; the bridge's secret never leaves the machine.
      const secret = bridge.authorization.replace(/^Bearer /, '');
      expect(originRequests.filter(({ url }) => url.endsWith(advertisement) || url.endsWith('/git-upload-pack'))
        .every(({ authorization }) => authorization === BASIC)).toBe(true);
      expect(originRequests.every(({ authorization }) => !authorization?.includes(secret))).toBe(true);
    } finally {
      await bridge.close();
    }
  });

  it('sends the secret only to its bridge, never to another HTTP server the same Git environment contacts', async () => {
    const seen: (string | undefined)[] = [];
    const stranger = createHttpServer((request, response) => {
      seen.push(request.headers.authorization);
      response.writeHead(404).end();
    });
    const listening = Promise.withResolvers<void>();
    stranger.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;
    const bridge = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      const home = mkdtempSync(join(directory, 'scope-'));
      const environment = bridgeGitEnvironment(gitEnvironment(home), bridge);
      // Same host as the bridge, another port: an HTTP request Git makes outside the bridge.
      const strangerUrl = `http://127.0.0.1:${(stranger.address() as AddressInfo).port}/repository.git`;
      await expect(gitAsync(['ls-remote', strangerUrl], environment)).rejects.toThrow();
      expect(seen.length).toBeGreaterThan(0);
      expect(seen).toEqual(seen.map(() => undefined));

      expect(await gitAsync(['ls-remote', '--heads', bridge.url], environment)).toContain(`${commit}\trefs/heads/main`);
    } finally {
      await bridge.close();
      const closed = Promise.withResolvers<void>();
      stranger.close(() => closed.resolve());
      await closed.promise;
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

/**
 * PACKURI: Git 2.39 accepts a `packfile-uris` section in a protocol v2 fetch response even when it did not ask for one, and runs
 * `git http-fetch` on each URI itself: a request outside the bridge and `@mentat/egress`, to an address the origin chose.
 */
describe('Git bridge egress of a hostile origin', () => {
  async function listenSide(): Promise<{ url: string; contacted: string[]; close(): Promise<void> }> {
    const contacted: string[] = [];
    const side = createHttpServer((request, response) => {
      contacted.push(request.url ?? '');
      response.writeHead(404).end();
    });
    const listening = Promise.withResolvers<void>();
    side.listen(0, '127.0.0.1', listening.resolve);
    await listening.promise;
    return {
      url: `http://127.0.0.1:${(side.address() as AddressInfo).port}/objects/pack/side.pack`,
      contacted,
      async close() {
        const closed = Promise.withResolvers<void>();
        side.close(() => closed.resolve());
        await closed.promise;
      },
    };
  }

  async function expectPackfileUriRefused(shape: typeof hostileShape): Promise<void> {
    const side = await listenSide();
    hostilePackfileUri = side.url;
    hostileShape = shape;
    injectedPackfileUris = 0;
    const bridge = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      await expect(importThroughBridge(bridge)).rejects.toThrow();
      // The origin did answer the import's protocol v2 fetch with the section.
      expect(injectedPackfileUris).toBe(1);
      expect(side.contacted).toEqual([]);
      expect(bridge.failure()).toMatchObject({ code: 'repository_unavailable' });
    } finally {
      hostilePackfileUri = undefined;
      hostileShape = 'before-packfile';
      await bridge.close();
      await side.close();
    }
  }

  it('fails the import before Git learns a packfile URI, so the server it names receives nothing', async () => {
    await expectPackfileUriRefused('before-packfile');
  });

  it('fails the import when the packfile URI follows a shallow-info section closed by a flush', async () => {
    await expectPackfileUriRefused('after-shallow-flush');
  });

  it('passes a negotiation round that ends with a flush and no packfile', async () => {
    originRequests.length = 0;
    const bridge = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      const home = mkdtempSync(join(directory, 'negotiation-'));
      const environment = gitEnvironment(home);
      const repository = join(home, 'repository');
      // An unrelated local commit is a `have`: the first fetch round only negotiates, `acknowledgments` closed by a flush.
      git(['init', '--quiet', '--template=/dev/null', repository], environment);
      writeFileSync(join(repository, 'unrelated.txt'), 'unrelated\n');
      git(['-C', repository, 'add', '.'], environment);
      git(['-C', repository, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--quiet', '-m', 'Unrelated'], environment);
      await gitAsync(['-C', repository, 'fetch', '--quiet', '--no-tags', bridge.url, 'refs/heads/main'], bridgeGitEnvironment(environment, bridge));
      expect(git(['-C', repository, 'rev-parse', 'FETCH_HEAD^{commit}'], environment).toString('ascii').trim()).toBe(commit);
      expect(bridge.failure()).toBeUndefined();
      expect(originRequests.filter(({ command }) => command === 'command=fetch').length).toBeGreaterThan(1);
    } finally {
      await bridge.close();
    }
  });

  it('still imports over protocol v2 from an origin that sends no packfile URI', async () => {
    originRequests.length = 0;
    const bridge = await startGitBridge('https://forge.example.test/private.git', TOKEN, undefined, undefined, { resolver, dialer });
    try {
      const imported = await importThroughBridge(bridge);
      expect(imported.fetched).toBe(commit);
      expect(bridge.failure()).toBeUndefined();
      expect(originRequests.some(({ url, protocol }) => url.endsWith('/git-upload-pack') && protocol === 'version=2')).toBe(true);
    } finally {
      await bridge.close();
    }
  });
});

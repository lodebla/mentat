import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { readLimits } from '../../../packages/instance/src/limits';
import { gitCapability } from '../../../packages/instance/src/capabilities';
import { internalGitHosts, type InternalGitHost } from '../../../packages/instance/src/telemetry';
import { EgressError, egressRequest, testEgressBoundary, type Dialer, type HostPolicy, type Resolver } from '@mentat/egress';
import {
  DEFAULT_REPOSITORY_EXCLUSIONS,
  MAX_REPOSITORY_FILE_BYTES,
  importRepositoryContent,
  type IncludedRepositoryEntry,
  type RepositoryContentImportResult,
  type RepositoryTreeEntry,
} from '@mentat/engine';
import type { ProjectSnapshot, RepositoryReference } from '@mentat/contract';
import { appendProjectEvent, recordRevisionMemory, renewCodeLinkedRevisions, type DatabaseConnection, type DatabaseEventListener } from '@mentat/db';
import type { CredentialVault } from '@mentat/secrets/vault';
import { readProjectSnapshot as readSharedProjectSnapshot } from '../../web/src/lib/projects';
import { createRepositorySilenceTimer, type RepositoryTimer } from './repository-silence';
import { LocalRepositoryError, snapshotLocalRepository } from './local-repository';
import { compareRepositoryReferences, replaceRepositoryArtifacts, requestRepositoryReferenceRefresh, type RepositoryReferenceUpdate } from './repository-reference-update';

const maximumPostBytes = 16 * 1024 * 1024;
const maximumTreeOutputBytes = 64 * 1024 * 1024;
const { repositoryMaxFiles: maximumRepositoryFiles, repositoryMaxTextBytes: maximumRepositoryTextBytes, repositoryMaxTransferBytes: maximumTransferredBytes, repositorySilenceMs } = readLimits();
const maximumBatchOutputBytes = Math.max(maximumTransferredBytes, maximumRepositoryTextBytes) + 64 * 1024 * 1024;
const transferUnit = maximumTransferredBytes >= 1_000_000_000 ? [1_000_000_000, 'GB'] as const
  : maximumTransferredBytes >= 1_000_000 ? [1_000_000, 'MB'] as const
    : maximumTransferredBytes >= 1_000 ? [1_000, 'kB'] as const : [1, 'byte'] as const;
const transferLimit = new Intl.NumberFormat('it-IT', { maximumFractionDigits: 9, useGrouping: false }).format(maximumTransferredBytes / transferUnit[0]);
const transferLimitMessage = `Il repository è troppo grande da scaricare (oltre ${transferLimit} ${transferUnit[1]}). Le esclusioni non riducono il trasferimento.`;

interface ImportWorkRow {
  readonly id: string;
  readonly account_id: string;
  readonly project_id: string;
  readonly command_id: string;
  readonly status: string;
}

interface ImportRow {
  readonly id: string;
  readonly account_id: string;
  readonly project_id: string;
  readonly command_id: string;
  readonly work_id: string;
  readonly url: string;
  readonly reference: string | null;
  readonly available_references: RepositoryReference[];
  readonly private: boolean;
  /** The privacy its producer fixed when the import was accepted (I13). */
  readonly is_private: boolean;
  readonly status: string;
  readonly username: string | null;
  /** `update` is the learner's «Aggiorna» of the existing source (G17), on the commit it was on when accepted. */
  readonly purpose: 'import' | 'update';
  readonly previous_commit: string | null;
  readonly excluded_paths: string[] | null;
  readonly reapply_exclusions: boolean;
  /** G20: the installed build version this import aligns «Impara Mentat» to; null for every choice of the learner. */
  readonly build_version: string | null;
}



interface GitTreeRecord {
  readonly mode: string;
  readonly type: string;
  readonly objectId: string;
  readonly path: Buffer;
}

interface BridgeFailure {
  readonly code: string;
  readonly message: string;
  readonly redirectUrl?: string;
}

class RepositoryImportFailure extends Error {
  constructor(
    readonly code: string,
    readonly publicMessage: string,
    readonly redirectUrl?: string,
  ) {
    super(publicMessage);
  }
}

interface GitBridge {
  readonly url: string;
  /** The `Authorization` value the bridge requires on every request: fresh per bridge, held only in memory, dead once it closes. */
  readonly authorization: string;
  readonly failure: () => BridgeFailure | undefined;
  /** True once any contacted origin (including redirect hops) is a configured intranet host. */
  readonly reachedInternalHost: () => boolean;
  close(): Promise<void>;
}

/** Boundary substitutes for DNS and the TLS connection; production uses the system ones, API tests the boundary of `MENTAT_TEST_MODE`. */
export interface GitBridgeNetwork {
  readonly resolver?: Resolver;
  readonly dialer?: Dialer;
}

/**
 * A-BRIDGE: a bridge listens on 127.0.0.1, where any local process can reach it, so it serves only requests that carry its own
 * random secret. Git sends it as a header (`http.<bridge url>.extraHeader`), never in the URL: the URL is an argument of `git`, which
 * `ps`, `/proc/<pid>/cmdline` and `GIT_TRACE` show to anyone, while the environment is readable only by this user and `GIT_TRACE_CURL`
 * redacts `Authorization`. The header is scoped to the bridge's URL, so any other HTTP request of the same `git` never carries it.
 */
function bridgeSecret(): { readonly authorization: string; authorizes(request: IncomingMessage): boolean } {
  const authorization = `Bearer ${randomBytes(32).toString('base64url')}`;
  const expected = Buffer.from(authorization);
  return {
    authorization,
    authorizes(request) {
      const offered = request.headers.authorization;
      if (typeof offered !== 'string') return false;
      const candidate = Buffer.from(offered);
      return candidate.length === expected.length && timingSafeEqual(candidate, expected);
    },
  };
}

/** A refused request: no body, no state of the import touched, the connection dropped. */
function refuseBridgeRequest(response: ServerResponse): void {
  response.writeHead(403, { connection: 'close' }).end();
}

/**
 * The import's Git environment that sends the bridge's secret to the bridge alone (exported for its test). `GIT_CONFIG_COUNT` needs
 * Git 2.31, the minimum `gitCapability` admits.
 */
export function bridgeGitEnvironment(environment: NodeJS.ProcessEnv, bridge: Pick<GitBridge, 'url' | 'authorization'>): NodeJS.ProcessEnv {
  const index = Number(environment.GIT_CONFIG_COUNT ?? '0');
  return {
    ...environment,
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: `http.${bridge.url}.extraHeader`,
    [`GIT_CONFIG_VALUE_${index}`]: `Authorization: ${bridge.authorization}`,
  };
}

/** The environment of every `git` an import runs (exported for the bridge's test). */
export function gitEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'core.hooksPath',
    GIT_CONFIG_VALUE_0: '/dev/null',
    GIT_CONFIG_KEY_1: 'protocol.file.allow',
    GIT_CONFIG_VALUE_1: 'never',
    GIT_CONFIG_KEY_2: 'http.followRedirects',
    GIT_CONFIG_VALUE_2: 'false',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
  };
}

async function runGit(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  input?: Buffer,
  maximumOutputBytes = maximumTreeOutputBytes,
): Promise<Buffer> {
  const child = spawn('git', [...args], { env: environment, stdio: ['pipe', 'pipe', 'ignore'] });
  const output: Buffer[] = [];
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  let outputBytes = 0;
  let tooMuchOutput = false;

  child.stdout.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length;
    if (outputBytes > maximumOutputBytes) {
      tooMuchOutput = true;
      child.kill('SIGKILL');
      return;
    }
    output.push(chunk);
  });
  child.once('error', reject);
  child.once('close', (code) => {
    if (tooMuchOutput) {
      reject(new RepositoryImportFailure('repository_too_large', 'Il repository supera il limite di trasferimento consentito.'));
    } else if (code !== 0) {
      reject(new RepositoryImportFailure('repository_unavailable', 'Il repository non è disponibile o non è leggibile.'));
    } else {
      resolve(Buffer.concat(output, outputBytes));
    }
  });
  child.stdin.end(input);
  return promise;
}

function parseInternalGitHosts(): InternalGitHost[] {
  try {
    return internalGitHosts();
  } catch {
    throw new RepositoryImportFailure('configuration_error', 'La configurazione degli host Git interni non è valida.');
  }
}

function egressPolicyFor(repositoryUrl: string, allowedInternalHosts: readonly InternalGitHost[]): {
  hostPolicy: HostPolicy;
  allowedPorts: number[];
} {
  const origin = new URL(repositoryUrl);
  const internalHosts = new Set(allowedInternalHosts.map(({ host }) => host));
  const allowedPorts = [...new Set([443, ...allowedInternalHosts.map(({ port }) => port)])];
  const hostPolicy: HostPolicy = (url, context) => {
    if (url.hostname.toLowerCase() !== origin.hostname.toLowerCase()) {
      return { allow: false, reason: 'Repository redirects to a different host.' };
    }
    if (context.previous && url.hostname.toLowerCase() !== context.previous.hostname.toLowerCase()) {
      return { allow: false, reason: 'Repository redirects to a different host.' };
    }
    const host = url.host.toLowerCase();
    const port = Number(url.port || 443);
    const internal = internalHosts.has(host);
    if (!allowedPorts.includes(port) || (port !== 443 && !internal)) {
      return { allow: false, reason: 'The repository host or port is not allowed.' };
    }
    return internal ? { allow: true, allowNonPublicAddresses: true } : { allow: true };
  };
  return { hostPolicy, allowedPorts };
}

function repositoryUrlAtEndpoint(baseUrl: string, localRequestUrl: string): string {
  const endpoint = new URL(localRequestUrl, 'http://127.0.0.1');
  const target = new URL(baseUrl);
  target.pathname = `${target.pathname.replace(/\/+$/, '')}${endpoint.pathname}`;
  target.search = endpoint.search;
  target.hash = '';
  return target.href;
}

function repositoryBaseFromFinalUrl(finalUrl: string): string {
  const endpoint = new URL(finalUrl);
  endpoint.pathname = endpoint.pathname.replace(/\/(?:info\/refs|git-upload-pack)$/, '').replace(/\/$/, '');
  endpoint.search = '';
  endpoint.hash = '';
  return endpoint.href;
}

function safeRedirectUrl(location: string, origin: string): string | undefined {
  try {
    const target = new URL(location, origin);
    if (target.protocol !== 'https:' || target.username !== '' || target.password !== '') return undefined;
    target.hash = '';
    return target.href;
  } catch {
    return undefined;
  }
}

function egressFailure(error: unknown, repositoryUrl: string): BridgeFailure {
  if (error instanceof EgressError) {
    if (error.code === 'host_not_allowed' && error.location) {
      const target = safeRedirectUrl(error.location, repositoryUrl);
      const origin = new URL(repositoryUrl);
      const redirectUrl = target ? repositoryBaseFromFinalUrl(target) : undefined;
      if (target && redirectUrl && redirectUrl.length <= 2048 &&
          new URL(target).hostname.toLowerCase() !== origin.hostname.toLowerCase()) {
        return {
          code: 'redirect_required',
          message: 'Il repository è stato spostato. Conferma il nuovo indirizzo per continuare.',
          redirectUrl,
        };
      }
    }
    if (error.code === 'address_blocked') {
      return { code: 'address_blocked', message: 'L’indirizzo del repository non è consentito.' };
    }
  }
  return { code: 'repository_unavailable', message: 'Il repository non è disponibile o non è leggibile.' };
}

async function readPostBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const content = Buffer.from(chunk);
    bytes += content.length;
    if (bytes > maximumPostBytes) {
      throw new RepositoryImportFailure('repository_request_too_large', 'La richiesta Git supera il limite consentito.');
    }
    chunks.push(content);
  }
  return Buffer.concat(chunks, bytes);
}

/**
 * PACKURI: in a protocol v2 fetch response Git acts on every section it knows, whether or not it asked for it, and one of them,
 * `packfile-uris`, makes it download from a URL of the origin's choosing itself (`git http-fetch`, system DNS), outside this
 * bridge and `@mentat/egress`. The bridge lets through only the sections that carry data, never an address; `packfile` is the last
 * one and the pack after it is opaque to Git's control flow. Anything else (an unknown section, a malformed packet) fails the import
 * before the packet reaches Git.
 */
const fetchResponseSections: Record<string, true> = { acknowledgments: true, 'shallow-info': true, 'wanted-refs': true, packfile: true };

/**
 * Whether a request to `git-upload-pack` is a protocol v2 command other than `ls-refs`, whose response the guard must read.
 * Git gzips a large v2 request body; a protocol v0 body starts with `want`, and its response cannot name a URL.
 */
function needsFetchResponseGuard(body: Buffer): boolean {
  let request = body;
  if (body[0] === 0x1f && body[1] === 0x8b) {
    try {
      request = gunzipSync(body, { maxOutputLength: maximumPostBytes });
    } catch {
      return true;
    }
  }
  const prefix = request.subarray(0, 4).toString('ascii');
  const length = /^[0-9a-fA-F]{4}$/.test(prefix) ? Number.parseInt(prefix, 16) : 0;
  const command = length > 4 ? request.subarray(4, length).toString('utf8').replace(/\n$/, '') : '';
  return command.startsWith('command=') && command !== 'command=ls-refs';
}

function fetchResponseGuard(): (chunk: Uint8Array) => void {
  const refused = () => new RepositoryImportFailure('repository_unavailable', 'Il server Git ha inviato una risposta non consentita.');
  let pending = Buffer.alloc(0);
  let state: 'header' | 'section' | 'done' = 'header';
  return (chunk) => {
    if (state === 'done') return;
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 4) {
      const prefix = pending.subarray(0, 4).toString('ascii');
      if (!/^[0-9a-fA-F]{4}$/.test(prefix)) throw refused();
      const length = Number.parseInt(prefix, 16);
      // Flush, delimiter or response end: the next packet, if any, is read as a section header. Git 2.39 accepts a `shallow-info`
      // section closed by a flush and still reads `wanted-refs`, `packfile-uris` and `packfile` after it, so only `packfile` ends
      // the inspection; a negotiation round that ends with a flush simply has no further packet.
      if (length <= 2) { state = 'header'; pending = pending.subarray(4); continue; }
      if (length < 4) throw refused();
      if (pending.length < length) break;
      if (state === 'header') {
        const section = pending.subarray(4, length).toString('utf8').replace(/\n$/, '');
        if (!Object.hasOwn(fetchResponseSections, section)) throw refused();
        if (section === 'packfile') { state = 'done'; break; }
        state = 'section';
      }
      pending = pending.subarray(length);
    }
    if (state === 'done') pending = Buffer.alloc(0);
  };
}

async function streamResponseBody(
  body: NodeJS.ReadableStream & AsyncIterable<Uint8Array>,
  response: ServerResponse,
  addTransferredBytes: (count: number) => void,
  inspect?: (chunk: Uint8Array) => void,
): Promise<void> {
  for await (const chunk of body) {
    addTransferredBytes(chunk.byteLength);
    inspect?.(chunk);
    if (!response.write(chunk)) await once(response, 'drain');
  }
  response.end();
}

export async function startGitBridge(
  repositoryUrl: string,
  token: string | undefined,
  timer?: RepositoryTimer,
  signal?: AbortSignal,
  network: GitBridgeNetwork = testEgressBoundary(),
): Promise<GitBridge> {
  const allowedInternalHosts = parseInternalGitHosts();
  const internalHosts = new Set(allowedInternalHosts.map(({ host }) => host));
  const egressPolicy = { ...egressPolicyFor(repositoryUrl, allowedInternalHosts), ...network };
  const abortController = new AbortController();
  if (signal?.aborted) abortController.abort();
  else signal?.addEventListener('abort', () => abortController.abort(), { once: true });
  let remoteBase = repositoryUrl;
  let reachedInternalHost = false;
  let transferredBytes = 0;
  let bridgeFailure: BridgeFailure | undefined;
  let activeRequests = 0;
  const secret = bridgeSecret();
  const silenceTimer = createRepositorySilenceTimer(() => {
    bridgeFailure = { code: 'repository_silence', message: 'Il server Git non risponde. Riprova.' };
    abortController.abort();
  }, repositorySilenceMs, timer);

  const server = createServer((request, response) => {
    if (!secret.authorizes(request)) {
      refuseBridgeRequest(response);
      return;
    }
    activeRequests += 1;
    silenceTimer.reset();
    void (async () => {
      if (request.method !== 'GET' && request.method !== 'POST') {
        response.writeHead(405).end();
        return;
      }
      const remoteUrl = repositoryUrlAtEndpoint(remoteBase, request.url ?? '/');
      const body = request.method === 'POST' ? await readPostBody(request) : undefined;
      const incomingHeaders = request.headers;
      const headers: Record<string, string> = {};
      const accept = incomingHeaders.accept;
      const contentType = incomingHeaders['content-type'];
      const gitProtocol = incomingHeaders['git-protocol'];
      if (typeof accept === 'string') headers.accept = accept;
      if (typeof contentType === 'string') headers['content-type'] = contentType;
      if (typeof gitProtocol === 'string') headers['git-protocol'] = gitProtocol;

      const remote = await egressRequest(remoteUrl, {
        ...egressPolicy,
        signal: abortController.signal,
        method: request.method as 'GET' | 'POST',
        ...(body === undefined ? {} : { body }),
        headers: (url) => token && url.origin === new URL(repositoryUrl).origin
          && ((url.pathname.endsWith('/info/refs') && url.searchParams.get('service') === 'git-upload-pack')
            || url.pathname.endsWith('/git-upload-pack'))
          ? { ...headers, authorization: `Basic ${Buffer.from(`git:${token}`).toString('base64')}` }
          : headers,
      });
      remoteBase = repositoryBaseFromFinalUrl(remote.finalUrl);
      if (remote.hops.some((hop) => internalHosts.has(new URL(hop.url).host.toLowerCase()))) reachedInternalHost = true;
      if (remote.status === 401 || remote.status === 403) {
        bridgeFailure = token
          ? { code: 'token_rejected', message: `Token non accettato da ${new URL(repositoryUrl).host}: aggiornalo.` }
          : { code: 'remote_rejected', message: 'Il server Git ha rifiutato l’accesso al repository.' };
        remote.body.destroy();
        response.writeHead(502).end();
        return;
      }
      if (remote.status < 200 || remote.status >= 300) {
        bridgeFailure = { code: 'repository_unavailable', message: 'Il repository non è disponibile o non è leggibile.' };
        remote.body.destroy();
        response.writeHead(502).end();
        return;
      }
      const contentTypeHeader = remote.headers['content-type'];
      response.writeHead(remote.status, typeof contentTypeHeader === 'string' ? { 'content-type': contentTypeHeader } : {});
      await streamResponseBody(remote.body, response, (count) => {
        silenceTimer.reset();
        transferredBytes += count;
        if (transferredBytes > maximumTransferredBytes) {
          throw new RepositoryImportFailure('repository_transfer_limit', transferLimitMessage);
        }
      }, body !== undefined && needsFetchResponseGuard(body) ? fetchResponseGuard() : undefined);
    })().catch((error: unknown) => {
      if (!bridgeFailure) {
        bridgeFailure = error instanceof RepositoryImportFailure
          ? { code: error.code, message: error.publicMessage }
          : egressFailure(error, repositoryUrl);
      }
      if (error instanceof RepositoryImportFailure && error.code === 'repository_transfer_limit') abortController.abort();
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }).finally(() => {
      activeRequests -= 1;
      if (activeRequests === 0) silenceTimer.clear();
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new RepositoryImportFailure('repository_unavailable', 'Il servizio Git locale non è disponibile.');
  }

  return {
    url: `http://127.0.0.1:${address.port}/`,
    authorization: secret.authorization,
    failure: () => bridgeFailure,
    reachedInternalHost: () => reachedInternalHost,
    async close() {
      silenceTimer.clear();
      abortController.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Exported for its test: a local folder's import reaches it only through `performImport`. */
export async function startLocalGitBridge(repositoryDirectory: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GitBridge> {
  let transferredBytes = 0;
  let failure: BridgeFailure | undefined;
  const children = new Set<ChildProcess>();
  const secret = bridgeSecret();
  const abort = () => { for (const child of children) child.kill('SIGKILL'); };
  signal?.addEventListener('abort', abort, { once: true });
  const count = (bytes: number) => {
    transferredBytes += bytes;
    if (transferredBytes > maximumTransferredBytes) {
      throw new RepositoryImportFailure('repository_transfer_limit', transferLimitMessage);
    }
  };
  const server = createServer((request, response) => {
    if (!secret.authorizes(request)) {
      refuseBridgeRequest(response);
      return;
    }
    void (async () => {
      signal?.throwIfAborted();
      const advertisement = request.method === 'GET' && (request.url ?? '').startsWith('/info/refs?service=git-upload-pack');
      const upload = request.method === 'POST' && request.url === '/git-upload-pack';
      if (!advertisement && !upload) { response.writeHead(404).end(); return; }
      const body = upload ? await readPostBody(request) : undefined;
      // A commit is a reference the learner may choose (G17): protocol v0 serves an unadvertised commit only when a published ref reaches it.
      const child = spawn('git', ['-c', 'uploadpack.allowFilter=true', '-c', 'uploadpack.allowReachableSHA1InWant=true', 'upload-pack', '--stateless-rpc',
        ...(advertisement ? ['--advertise-refs'] : []), repositoryDirectory], {
        env: { ...environment, GIT_PROTOCOL: 'version=0' }, stdio: ['pipe', 'pipe', 'ignore'],
      });
      children.add(child);
      response.once('close', () => { if (!response.writableFinished) child.kill('SIGKILL'); });
      const exit = Promise.withResolvers<void>();
      child.once('error', exit.reject);
      child.once('close', (code) => code === 0 ? exit.resolve() : exit.reject(new Error('Git upload-pack failed')));
      void exit.promise.catch(() => undefined);
      child.stdin.on('error', () => undefined);
      child.stdin.end(body);
      try {
        response.writeHead(200, { 'content-type': advertisement ? 'application/x-git-upload-pack-advertisement' : 'application/x-git-upload-pack-result' });
        if (advertisement) {
          const payload = Buffer.from('# service=git-upload-pack\n');
          const header = Buffer.concat([Buffer.from((payload.length + 4).toString(16).padStart(4, '0')), payload, Buffer.from('0000')]);
          count(header.length);
          response.write(header);
        }
        await streamResponseBody(child.stdout, response, count);
        await exit.promise;
      } finally {
        children.delete(child);
        child.kill('SIGKILL');
        await exit.promise.catch(() => undefined);
      }
    })().catch((error: unknown) => {
      if (!failure) failure = error instanceof RepositoryImportFailure
        ? { code: error.code, message: error.publicMessage }
        : { code: 'repository_unavailable', message: 'Il repository non è disponibile o non è leggibile.' };
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    });
  });
  const listening = Promise.withResolvers<void>();
  server.once('error', listening.reject);
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Local Git bridge failed.');
  return {
    url: `http://127.0.0.1:${address.port}/`,
    authorization: secret.authorization,
    failure: () => failure,
    reachedInternalHost: () => false,
    async close() {
      signal?.removeEventListener('abort', abort);
      abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseReferences(output: Buffer): RepositoryReference[] {
  const references = new Map<string, string>();
  for (const line of output.toString('utf8').split('\n')) {
    if (!line) continue;
    const separator = line.indexOf('\t');
    if (separator <= 0) continue;
    const commit = line.slice(0, separator);
    const name = line.slice(separator + 1);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) continue;
    if (name.endsWith('^{}')) {
      const peeled = name.slice(0, -3);
      if (references.has(peeled)) references.set(peeled, commit);
      continue;
    }
    if (name.startsWith('refs/heads/') || name.startsWith('refs/tags/')) references.set(name, commit);
  }
  return [...references].map(([name, commit]) => ({ name, commit })).sort((left, right) => left.name.localeCompare(right.name));
}

function resolveRequestedReference(
  requested: string | null,
  references: readonly RepositoryReference[],
): { selected?: string; choices?: RepositoryReference[] } {
  if (requested === null) return { choices: [...references] };
  const exact = references.find((reference) => reference.name === requested);
  if (exact) return { selected: exact.name };
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(requested)) return { selected: requested };
  if (requested.startsWith('refs/')) return {};
  const choices = references.filter((reference) =>
    reference.name === `refs/heads/${requested}` || reference.name === `refs/tags/${requested}`);
  if (choices.length === 1) return { selected: choices[0]?.name };
  if (choices.length > 1) return { choices };
  return {};
}

/** The name the learner reads: `main` for `refs/heads/main`, `v1` for `refs/tags/v1`, a commit as it is. */
function shortReference(reference: string): string {
  if (reference.startsWith('refs/heads/')) return reference.slice('refs/heads/'.length);
  if (reference.startsWith('refs/tags/')) return reference.slice('refs/tags/'.length);
  return reference;
}

function briefGitLabel(label: string): string {
  return label.length <= 200 ? label : `${label.slice(0, 199)}…`;
}

/** G17: why an update cannot follow its reference, in the learner's words; the origin is the host, or the local folder. */
function missingReferenceMessage(reference: string, url: string, ambiguous: boolean): string {
  const origin = briefGitLabel(url.startsWith('local:') ? url : new URL(url).host);
  if (ambiguous) return `Il riferimento \`${briefGitLabel(reference)}\` indica più branch o tag su \`${origin}\`: scegline uno.`;
  if (reference.startsWith('refs/heads/')) return `Il branch \`${briefGitLabel(shortReference(reference))}\` non esiste più su \`${origin}\`.`;
  if (reference.startsWith('refs/tags/')) return `Il tag \`${briefGitLabel(shortReference(reference))}\` non esiste più su \`${origin}\`.`;
  return `Il riferimento \`${briefGitLabel(reference)}\` non esiste su \`${origin}\`.`;
}

function parseTree(output: Buffer): GitTreeRecord[] {
  const records: GitTreeRecord[] = [];
  let start = 0;
  while (start < output.length) {
    const end = output.indexOf(0, start);
    if (end < 0) throw new RepositoryImportFailure('repository_unavailable', 'L’albero del repository non è leggibile.');
    const record = output.subarray(start, end);
    const separator = record.indexOf(0x09);
    if (separator < 0) throw new RepositoryImportFailure('repository_unavailable', 'L’albero del repository non è leggibile.');
    const metadata = record.subarray(0, separator).toString('ascii').split(' ');
    const mode = metadata[0] ?? '';
    const type = metadata[1] ?? '';
    const objectId = metadata[2] ?? '';
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(objectId)) {
      throw new RepositoryImportFailure('repository_unavailable', 'L’albero del repository non è leggibile.');
    }
    records.push({ mode, type, objectId, path: Buffer.from(record.subarray(separator + 1)) });
    start = end + 1;
  }
  return records;
}

function parseBatchCheck(output: Buffer): Map<string, number | null> {
  const sizes = new Map<string, number | null>();
  for (const line of output.toString('ascii').split('\n')) {
    if (!line) continue;
    const [objectId, type, size] = line.split(' ');
    if (!objectId) continue;
    sizes.set(objectId, type === 'blob' && size && /^\d+$/.test(size) ? Number(size) : null);
  }
  return sizes;
}

function parseBatchContents(output: Buffer): Map<string, Buffer> {
  const contents = new Map<string, Buffer>();
  let position = 0;
  while (position < output.length) {
    const headerEnd = output.indexOf(0x0a, position);
    if (headerEnd < 0) break;
    const header = output.subarray(position, headerEnd).toString('ascii');
    const [objectId, type, sizeText] = header.split(' ');
    if (!objectId || type !== 'blob' || !sizeText || !/^\d+$/.test(sizeText)) {
      throw new RepositoryImportFailure('repository_unavailable', 'Il contenuto del repository non è leggibile.');
    }
    const size = Number(sizeText);
    const contentStart = headerEnd + 1;
    const contentEnd = contentStart + size;
    if (contentEnd >= output.length || output[contentEnd] !== 0x0a) {
      throw new RepositoryImportFailure('repository_unavailable', 'Il contenuto del repository non è leggibile.');
    }
    contents.set(objectId, output.subarray(contentStart, contentEnd));
    position = contentEnd + 1;
  }
  return contents;
}

async function loadRepositoryTree(
  repositoryDirectory: string,
  commit: string,
  environment: NodeJS.ProcessEnv,
): Promise<RepositoryTreeEntry[]> {
  const treeOutput = await runGit(
    ['-C', repositoryDirectory, 'ls-tree', '-r', '-z', '--full-tree', commit],
    environment,
    undefined,
    maximumTreeOutputBytes,
  );
  const records = parseTree(treeOutput);
  const blobIds = [...new Set(records.filter((record) => record.type === 'blob').map((record) => record.objectId))];
  const checkOutput = await runGit(
    ['-C', repositoryDirectory, 'cat-file', '--batch-check'],
    environment,
    Buffer.from(`${blobIds.join('\n')}\n`),
    maximumTreeOutputBytes,
  );
  const sizes = parseBatchCheck(checkOutput);
  const neededIds = blobIds.filter((id) => (sizes.get(id) ?? null) !== null && (sizes.get(id) ?? Infinity) <= MAX_REPOSITORY_FILE_BYTES);
  const contents = neededIds.length === 0
    ? new Map<string, Buffer>()
    : parseBatchContents(await runGit(
        ['-C', repositoryDirectory, 'cat-file', '--batch'],
        environment,
        Buffer.from(`${neededIds.join('\n')}\n`),
        maximumBatchOutputBytes,
      ));

  const entries: RepositoryTreeEntry[] = [];
  for (const record of records) {
    if (record.mode === '160000' || record.type === 'commit') {
      entries.push({ path: record.path, kind: 'submodule', commit: record.objectId });
      continue;
    }
    if (record.type !== 'blob') continue;
    const size = sizes.get(record.objectId) ?? null;
    const bytes = contents.get(record.objectId);
    if (size === null || size > MAX_REPOSITORY_FILE_BYTES || bytes === undefined) {
      entries.push({ path: record.path, kind: 'oversized' });
    } else if (record.mode === '120000') {
      entries.push({ path: record.path, kind: 'symlink', target: bytes });
    } else {
      entries.push({ path: record.path, kind: 'file', bytes });
    }
  }
  return entries;
}

async function readProjectSnapshot(
  client: DatabaseEventListener,
  projectId: string,
  accountId: string,
  seq: number,
): Promise<ProjectSnapshot> {
  const snapshot = await readSharedProjectSnapshot(client, accountId, projectId, true);
  if (!snapshot) throw new RepositoryImportFailure('project_missing', 'Il progetto non è disponibile.');
  return { ...snapshot, asOfSeq: seq };
}

async function startImportWork(
  database: DatabaseConnection,
  workId: string,
  now: Date,
): Promise<{ readonly work: ImportWorkRow; readonly importing: ImportRow; readonly lease: string } | null> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const owner = await client.query<{ account_id: string }>('SELECT account_id FROM work_items WHERE id = $1', [workId]);
    const accountId = owner.rows[0]?.account_id;
    if (!accountId) {
      await client.query('COMMIT');
      return null;
    }
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [accountId],
    );
    const workResult = await client.query<ImportWorkRow>(
      `SELECT id, account_id, project_id, command_id, status
       FROM work_items WHERE id = $1 FOR UPDATE`,
      [workId],
    );
    const work = workResult.rows[0];
    if (!work || work.status === 'completed' || work.status === 'failed') {
      await client.query('COMMIT');
      return null;
    }
    if (activeAccount.rowCount === 0) {
      await client.query(`UPDATE work_items SET status = 'accepted', queued_at = NULL WHERE id = $1`, [workId]);
      await client.query('COMMIT');
      return null;
    }
    const importResult = await client.query<ImportRow>(
      `SELECT i.id, i.account_id, i.project_id, i.command_id, i.work_id, i.url, i.reference, i.available_references, i.status, i.private, i.is_private,
              i.purpose, i.previous_commit, i.excluded_paths, i.reapply_exclusions, i.build_version,
              (SELECT username FROM accounts WHERE id = i.account_id) AS username
       FROM repository_imports i WHERE i.work_id = $1 FOR UPDATE`,
      [workId],
    );
    const importing = importResult.rows[0];
    if (!importing || importing.status !== 'accepted') {
      await client.query('COMMIT');
      return null;
    }
    const lease = randomUUID();
    await client.query(
      `UPDATE work_items SET status = 'running', lease_token = $3, started_at = COALESCE(started_at, $2), attempt_count = attempt_count + 1
       WHERE id = $1`,
      [workId, now, lease],
    );
    await client.query(`UPDATE repository_imports SET status = 'running', updated_at = $2 WHERE id = $1`, [importing.id, now]);
    await client.query('COMMIT');
    return { work, importing, lease };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function finishImportWork(
  database: DatabaseConnection,
  work: ImportWorkRow,
  importing: ImportRow,
  lease: string,
  outcome: {
    readonly status: 'awaiting_reference' | 'completed' | 'failed' | 'redirect_required' | 'up_to_date';
    readonly eventType: string;
    readonly now: Date;
    readonly reference?: string;
    /** The commit an update reached (the same one when «Già aggiornato»). */
    readonly newCommit?: string;
    readonly message?: string;
    readonly references?: readonly RepositoryReference[];
    readonly failure?: BridgeFailure;
    readonly report?: Omit<RepositoryContentImportResult, 'included'>;
    readonly source?: {
      readonly id: string;
      readonly url: string;
      /** Private because the learner said so, the source is a local folder, or an intranet origin was contacted. */
      readonly isPrivate: boolean;
      readonly reference: string;
      readonly snapshotId: string;
      readonly commit: string;
    };
    readonly entries?: IncludedRepositoryEntry[];
  },
): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [work.account_id],
    );
    // The project first, then its work, as «Archivia», «Annulla» and the credential disconnection: never the opposite order.
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [work.project_id, work.account_id]);
    const current = await client.query<ImportWorkRow & { lease_token: string | null }>(
      `SELECT id, account_id, project_id, command_id, status, lease_token FROM work_items WHERE id = $1 FOR UPDATE`,
      [work.id],
    );
    const currentWork = current.rows[0];
    if (!currentWork || currentWork.status !== 'running' || currentWork.lease_token !== lease) {
      await client.query('COMMIT');
      return;
    }
    if (activeAccount.rowCount === 0) {
      await client.query(`UPDATE work_items SET status = 'accepted', queued_at = NULL WHERE id = $1`, [work.id]);
      await client.query(`UPDATE repository_imports SET status = 'accepted', updated_at = $2 WHERE id = $1`, [importing.id, outcome.now]);
      await client.query('COMMIT');
      return;
    }
    if (project.rowCount === 0) {
      await client.query(`UPDATE work_items SET status = 'failed', completed_at = $2, outcome = $3::jsonb WHERE id = $1`, [work.id, outcome.now, JSON.stringify({ status: 'failed', reason: 'project_missing' })]);
      await client.query('COMMIT');
      return;
    }

    let sourceId: string | undefined;
    let snapshotId: string | undefined;
    let renewal: Awaited<ReturnType<typeof renewCodeLinkedRevisions>> = { effects: [], queued: [] };
    let changes: RepositoryReferenceUpdate | undefined;
    let previousSnapshotId: string | null = null;
    if (outcome.source && outcome.report && outcome.entries) {
      snapshotId = outcome.source.snapshotId;
      if (importing.purpose === 'update') {
        // The new copy joins the existing source: the earlier copies stay, the source points to the new one.
        const existing = await client.query<{ id: string; current_snapshot_id: string }>(
          'SELECT id, current_snapshot_id FROM repository_sources WHERE project_id = $1 AND account_id = $2 FOR UPDATE',
          [work.project_id, work.account_id],
        );
        sourceId = existing.rows[0]?.id;
        if (!sourceId) throw new RepositoryImportFailure('project_missing', 'La fonte del progetto non è più disponibile.');
        const prior = existing.rows[0]!;
        previousSnapshotId = prior.current_snapshot_id;
        const roadmap = await client.query<{ proposal: NonNullable<ProjectSnapshot['roadmap']>['proposal'] }>(
          `SELECT proposal FROM project_roadmaps WHERE project_id=$1 AND status='approved'`, [work.project_id]);
        changes = await compareRepositoryReferences(client, {
          accountId: work.account_id, projectId: work.project_id, previousSnapshotId: prior.current_snapshot_id,
          next: { ...outcome.report, included: outcome.entries }, roadmap: roadmap.rows[0]?.proposal ?? null,
        });
      } else {
        sourceId = outcome.source.id;
        await client.query(
          `INSERT INTO repository_sources (id, account_id, project_id, url, ref, current_snapshot_id, created_at, private, is_private)
           VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8)`,
          [sourceId, work.account_id, work.project_id, outcome.source.url, outcome.source.reference, outcome.now, importing.private,
            importing.is_private || importing.private || outcome.source.isPrivate],
        );
      }
      // G20: the copy of an import that aligns to a build carries its version; «Applica» on the same commit keeps the version of the copy.
      await client.query(
        `INSERT INTO repository_snapshots
           (id, source_id, account_id, project_id, commit_id, ref, counts, import_report, excluded_paths, created_at, change_report, build_version)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11::jsonb,
                 COALESCE($12, CASE WHEN $13 THEN (SELECT build_version FROM repository_snapshots WHERE id = $14) END))`,
        [snapshotId, sourceId, work.account_id, work.project_id, outcome.source.commit, outcome.source.reference,
          JSON.stringify(outcome.report.counts), JSON.stringify(outcome.report), JSON.stringify(importing.excluded_paths ?? DEFAULT_REPOSITORY_EXCLUSIONS),
          outcome.now, changes ? JSON.stringify(changes.report) : null, importing.build_version, importing.reapply_exclusions, previousSnapshotId],
      );
      const savedContents = new Set<string>();
      for (const entry of outcome.entries) {
        const digest = createHash('sha256').update(entry.bytes).digest('hex');
        const contentBytes = Buffer.from(entry.bytes.buffer, entry.bytes.byteOffset, entry.bytes.byteLength);
        if (!savedContents.has(digest)) {
          await client.query(
            `INSERT INTO repository_contents (account_id, digest, byte_size, content, created_at)
             VALUES ($1, $2, $3, $4, $5) ON CONFLICT (account_id, digest) DO NOTHING`,
            [work.account_id, digest, entry.bytes.byteLength, contentBytes, outcome.now],
          );
          savedContents.add(digest);
        }
        await client.query(
          `INSERT INTO repository_snapshot_files (snapshot_id, account_id, path, kind, digest, alias_target_path)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [snapshotId, work.account_id, entry.path, entry.kind, digest, entry.kind === 'alias' ? entry.targetPath : null],
        );
      }
      // G20: «Impara Mentat» may move to another repository (a fork, or the administrator's URL): the source follows the import.
      await client.query('UPDATE repository_sources SET current_snapshot_id = $2, ref = $3, url = $4, is_private = is_private OR $5 WHERE id = $1',
        [sourceId, snapshotId, outcome.source.reference, importing.url, importing.is_private || outcome.source.isPrivate]);
      // An unapproved proposal cites the previous copy. Do not let it be approved or link into the new one.
      await client.query(`UPDATE project_roadmaps SET version=version+1, status='failed', proposal=NULL,
        issues='[]'::jsonb, failure='repository_changed' WHERE project_id=$1 AND status='proposed'`, [work.project_id]);
      // G17: in the same transaction, under the project lock, the code-linked targets move to a new revision with the new copy.
      if (importing.purpose === 'update' && !importing.reapply_exclusions) {
        renewal = await renewCodeLinkedRevisions(client, { accountId: work.account_id, projectId: work.project_id, now: outcome.now, causedBy: work.command_id });
      }
      if (changes?.concepts) {
        await client.query(`UPDATE project_roadmaps SET proposal=jsonb_set(proposal, '{concepts}', $2::jsonb),
          version=version+$3 WHERE project_id=$1`, [work.project_id, JSON.stringify(changes.concepts), renewal.effects.length ? 0 : 1]);
      }
    } else if (outcome.status === 'up_to_date' && outcome.reference) {
      await client.query(`UPDATE repository_sources SET ref = $3, url = $4, is_private = is_private OR $5
        WHERE project_id = $1 AND account_id = $2 AND (ref <> $3 OR url <> $4)`,
        [work.project_id, work.account_id, outcome.reference, importing.url, importing.is_private]);
      // Already on the commit of the build: the current copy is that version (G20).
      if (importing.build_version !== null) {
        await client.query(`UPDATE repository_snapshots s SET build_version = $3 FROM repository_sources source
          WHERE source.project_id = $1 AND source.account_id = $2 AND s.id = source.current_snapshot_id AND s.build_version IS DISTINCT FROM $3`,
          [work.project_id, work.account_id, importing.build_version]);
      }
    }

    await client.query(
      `UPDATE repository_imports
       SET status = $2, reference = COALESCE($3, reference), available_references = $4::jsonb,
           redirect_url = $5, error_code = $6, message = $7, updated_at = $8, completed_at = $8, new_commit = $9
       WHERE id = $1`,
      [importing.id, outcome.status, outcome.reference ?? null, JSON.stringify(outcome.references ?? importing.available_references),
        outcome.failure?.redirectUrl ?? null, outcome.failure?.code ?? null, outcome.failure?.message ?? outcome.message ?? null, outcome.now,
        outcome.newCommit ?? null],
    );
    await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [work.project_id, outcome.now]);
    const nextSequence = await client.query<{ seq: number }>(
      'SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1',
      [work.project_id],
    );
    const seq = Number(nextSequence.rows[0]?.seq ?? 1);
    if (changes && snapshotId) {
      const change = { accountId: work.account_id, projectId: work.project_id, now: outcome.now, seq, snapshotId };
      await requestRepositoryReferenceRefresh(client, {
        ...change, commandId: work.command_id, affectedConcepts: changes.affectedConcepts, maxRestarts: Math.min(1, Math.max(0, readLimits().roadmapRestarts)),
      });
      await replaceRepositoryArtifacts(client, { ...change, artifacts: changes.artifacts });
    }
    const data = await readProjectSnapshot(client, work.project_id, work.account_id, seq);
    const event = await appendProjectEvent(client, {
      projectId: work.project_id,
      type: outcome.eventType,
      now: outcome.now,
      causedBy: work.command_id,
      refs: { projectId: work.project_id, repositoryImportId: importing.id, workId: work.id, ...(sourceId ? { sourceId } : {}), ...(snapshotId ? { snapshotId } : {}) },
      data,
    });
    // Every new target revision starts its own memory at this fact; the earlier revisions' history is untouched (V02).
    if (renewal.effects.length > 0) {
      await recordRevisionMemory(client, { projectId: work.project_id, effects: renewal.effects, eventId: event.eventId, seq: event.seq });
    }
    const workStatus = outcome.status === 'failed' ? 'failed' : 'completed';
    await client.query(
      `UPDATE work_items SET status = $2, completed_seq = $3, completed_at = $4, outcome = $5::jsonb WHERE id = $1`,
      [work.id, workStatus, event.seq, outcome.now, JSON.stringify({ status: outcome.status, errorCode: outcome.failure?.code ?? null })],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function missingExclusionsCommit(importing: ImportRow): RepositoryImportFailure {
  const origin = importing.url.startsWith('local:') ? importing.url : new URL(importing.url).host;
  const host = origin.length <= 350 ? origin : `${origin.slice(0, 349)}…`;
  return new RepositoryImportFailure('repository_commit_unavailable',
    `Il commit \`${importing.previous_commit!.slice(0, 7)}\` non è più disponibile su \`${host}\`: usa Aggiorna`);
}

async function performImport(
  importing: ImportRow,
  token: string | undefined,
  timer?: RepositoryTimer,
  signal?: AbortSignal,
): Promise<
  | { readonly status: 'awaiting_reference'; readonly references: readonly RepositoryReference[] }
  | { readonly status: 'up_to_date'; readonly reference: string; readonly commit: string }
  | { readonly status: 'reference_missing'; readonly references: readonly RepositoryReference[]; readonly message: string }
  | {
    readonly status: 'completed'; readonly reference: string; readonly commit: string; readonly report: Omit<RepositoryContentImportResult, 'included'>;
    readonly entries: IncludedRepositoryEntry[]; readonly reachedInternalHost: boolean;
  }
> {
  const git = gitCapability();
  if (!git.available) throw new RepositoryImportFailure('configuration_error', git.reason ?? 'Git non disponibile.');
  const prefix = `mentat-repository-${importing.work_id}-`;
  for (const name of await readdir(tmpdir())) {
    if (name.startsWith(prefix)) await rm(join(tmpdir(), name), { recursive: true, force: true });
  }
  const temporaryDirectory = await mkdtemp(join(tmpdir(), prefix));
  const home = join(temporaryDirectory, 'home');
  const repositoryDirectory = join(temporaryDirectory, 'repository.git');
  const environment = gitEnvironment(home);
  let bridge: GitBridge | undefined;
  let localSnapshot: { reference: string; close(): Promise<void> } | undefined;
  try {
    await mkdir(home, { recursive: true });
    await runGit(['init', '--bare', '--quiet', '--template=/dev/null', repositoryDirectory], environment);
    let sourceUrl: string;
    let requested = importing.reapply_exclusions ? importing.previous_commit : importing.reference;
    if (importing.url.startsWith('local:')) {
      const root = process.env.MENTAT_REPOSITORY_ROOT;
      if (!root || !importing.username || process.env.MENTAT_DEPLOYMENT_MODE === 'managed') {
        throw new RepositoryImportFailure('configuration_error', 'Cartella locale non disponibile.');
      }
      const localSource = join(temporaryDirectory, 'local.git');
      await runGit(['init', '--bare', '--quiet', '--template=/dev/null', localSource], environment);
      try {
        localSnapshot = await snapshotLocalRepository(root, importing.username, importing.url.slice(6), localSource, signal);
        requested ??= localSnapshot.reference;
      } catch (error) {
        if (error instanceof LocalRepositoryError) throw new RepositoryImportFailure(
          error.message.includes('limite di trasferimento') ? 'repository_transfer_limit' : 'local_repository_invalid', error.message,
        );
        throw new RepositoryImportFailure('local_repository_invalid', 'Percorso locale non consentito o non disponibile.');
      }
      if (importing.reapply_exclusions && requested && requested !== localSnapshot.reference) {
        // The local bridge only serves commits reachable from its published refs; leftover objects do not make a commit available.
        const containing = await runGit(['-C', localSource, 'for-each-ref', '--contains', requested,
          '--count=1', '--format=%(refname)', 'refs/heads', 'refs/tags'], environment).catch((error: unknown) => {
          if (error instanceof RepositoryImportFailure && error.code === 'repository_unavailable') throw missingExclusionsCommit(importing);
          throw error;
        });
        if (!containing.length) throw missingExclusionsCommit(importing);
      }
      bridge = await startLocalGitBridge(localSource, environment, signal);
      sourceUrl = bridge.url;
    } else {
      bridge = await startGitBridge(importing.url, token, timer, signal);
      sourceUrl = bridge.url;
    }
    const bridgeEnvironment = bridgeGitEnvironment(environment, bridge);
    const remoteRefsOutput = await runGit(['ls-remote', '--heads', '--tags', sourceUrl], bridgeEnvironment);
    const bridgeFailure = bridge?.failure();
    if (bridgeFailure) throw new RepositoryImportFailure(bridgeFailure.code, bridgeFailure.message, bridgeFailure.redirectUrl);
    const references = parseReferences(remoteRefsOutput);
    const selected = resolveRequestedReference(requested, references);
    if (importing.purpose === 'update' && requested !== null && (selected.choices || !selected.selected)) {
      return { status: 'reference_missing', references: selected.choices ?? references, message: missingReferenceMessage(requested, importing.url, selected.choices !== undefined) };
    }
    if (references.length === 0 && !requested?.match(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)) {
      throw new RepositoryImportFailure('no_references', 'Il repository non pubblica branch o tag importabili.');
    }
    if (selected.choices) return { status: 'awaiting_reference', references: selected.choices };
    if (!selected.selected) {
      throw new RepositoryImportFailure('reference_not_found', 'Scegli un branch, un tag o un commit disponibile.');
    }
    const fullReference = selected.selected;
    // «Aggiorna» towards the commit the project is already on: «Già aggiornato», nothing to download and no new copy (G17).
    const announced = references.find(({ name }) => name === fullReference)?.commit
      ?? (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(fullReference) ? fullReference : undefined);
    if (importing.purpose === 'update' && !importing.reapply_exclusions && announced !== undefined && announced === importing.previous_commit) {
      return { status: 'up_to_date', reference: fullReference, commit: announced };
    }
    try {
      await runGit([
        '-C', repositoryDirectory,
        'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--filter=blob:limit=1000000',
        sourceUrl, fullReference,
      ], bridgeEnvironment);
    } catch (error) {
      if (importing.reapply_exclusions && !bridge.failure() && error instanceof RepositoryImportFailure && error.code === 'repository_unavailable') {
        throw missingExclusionsCommit(importing);
      }
      throw error;
    }
    const fetchFailure = bridge?.failure();
    if (fetchFailure) throw new RepositoryImportFailure(fetchFailure.code, fetchFailure.message, fetchFailure.redirectUrl);
    const commitOutput = await runGit(['-C', repositoryDirectory, 'rev-parse', 'FETCH_HEAD^{commit}'], environment);
    const commit = commitOutput.toString('ascii').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new RepositoryImportFailure('repository_unavailable', 'Il commit richiesto non è disponibile.');
    }
    if (importing.reapply_exclusions && commit !== importing.previous_commit) throw missingExclusionsCommit(importing);
    if (importing.purpose === 'update' && !importing.reapply_exclusions && commit === importing.previous_commit) {
      return { status: 'up_to_date', reference: fullReference, commit };
    }
    // The fetch filtered the large blobs: reading their size makes Git fetch them lazily from the bridge, which since A-BRIDGE answers
    // only requests carrying its secret, so the tree is read with the bridge's environment while the bridge is still open.
    const tree = await loadRepositoryTree(repositoryDirectory, commit, bridgeEnvironment);
    const content = importRepositoryContent(tree, { excludedPaths: importing.excluded_paths ?? DEFAULT_REPOSITORY_EXCLUSIONS });
    if (content.counts.files > maximumRepositoryFiles || content.counts.bytes > maximumRepositoryTextBytes) {
      const folders = new Map<string, number>();
      for (const entry of content.included) {
        let slash = entry.path.indexOf('/');
        while (slash >= 0) {
          const folder = entry.path.slice(0, slash);
          folders.set(folder, (folders.get(folder) ?? 0) + (entry.kind === 'file' ? entry.bytes.byteLength : 0));
          slash = entry.path.indexOf('/', slash + 1);
        }
      }
      const largest = [...folders].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5).map(([folder]) => folder.slice(0, 60)).join(', ');
      const detail = largest ? ` Cartelle più grandi da escludere: ${largest}.` : '';
      throw new RepositoryImportFailure('repository_content_limit', `Il repository supera il limite di contenuto consentito.${detail}`);
    }
    return {
      status: 'completed',
      reference: importing.reapply_exclusions ? importing.reference! : fullReference,
      commit,
      report: {
        counts: content.counts,
        excluded: content.excluded,
        excludedByReason: content.excludedByReason,
      },
      entries: content.included,
      reachedInternalHost: bridge.reachedInternalHost(),
    };
  } catch (error) {
    const bridgeFailure = bridge?.failure();
    if (bridgeFailure) throw new RepositoryImportFailure(bridgeFailure.code, bridgeFailure.message, bridgeFailure.redirectUrl);
    if (error instanceof RepositoryImportFailure) throw error;
    throw new RepositoryImportFailure('repository_unavailable', 'Il repository non è disponibile o non è leggibile.');
  } finally {
    await bridge?.close().catch(() => undefined);
    await localSnapshot?.close().catch(() => undefined);
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

async function processLockedRepositoryImport(
  database: DatabaseConnection,
  vault: CredentialVault,
  now: () => Date,
  workId: string,
  timer?: RepositoryTimer,
  signal?: AbortSignal,
): Promise<void> {
  const start = await startImportWork(database, workId, now());
  if (!start) return;
  const { work, importing, lease } = start;
  try {
    let token: string | undefined;
    if (importing.private) {
      const credential = (await vault.listGitCredentials(work.account_id)).find((item) =>
        item.sourceId === work.project_id && item.origin === new URL(importing.url).origin);
      if (credential) {
        try {
          token = await vault.readSecret({
            ownerKind: 'account', kind: 'git_token', accountId: work.account_id,
            credentialId: credential.credentialId, sourceId: work.project_id, origin: new URL(importing.url).origin,
          }) ?? undefined;
        } catch {
          token = undefined;
        }
      }
      if (!token) throw new RepositoryImportFailure('credential_missing', 'Credenziale Git da ricollegare.');
    }
    const result = await performImport(importing, token, timer, signal);
    if (result.status === 'awaiting_reference') {
      await finishImportWork(database, work, importing, lease, {
        status: 'awaiting_reference',
        eventType: 'repository_reference_selection_required',
        now: now(),
        references: result.references,
      });
      return;
    }
    if (result.status === 'up_to_date') {
      await finishImportWork(database, work, importing, lease, {
        status: 'up_to_date',
        eventType: 'repository_update_completed',
        now: now(),
        reference: result.reference,
        newCommit: result.commit,
        message: 'Già aggiornato.',
      });
      return;
    }
    if (result.status === 'reference_missing') {
      // The current copy stays; the learner chooses another reference among the ones the origin publishes now.
      await finishImportWork(database, work, importing, lease, {
        status: 'failed',
        eventType: 'repository_update_failed',
        now: now(),
        references: result.references,
        failure: { code: 'reference_missing', message: result.message },
      });
      return;
    }
    const update = importing.purpose === 'update';
    await finishImportWork(database, work, importing, lease, {
      status: 'completed',
      eventType: update ? 'repository_update_completed' : 'repository_import_succeeded',
      now: now(),
      reference: result.reference,
      ...(update ? {
        newCommit: result.commit,
        message: importing.reapply_exclusions
          ? `Esclusioni applicate al commit \`${result.commit.slice(0, 7)}\`.`
          : `\`${briefGitLabel(shortReference(result.reference))}\`: da \`${(importing.previous_commit ?? '').slice(0, 7)}\` a \`${result.commit.slice(0, 7)}\``,
      } : {}),
      source: {
        // A first import creates the source (a private one is keyed by the project, like its credential); an update reuses it.
        id: importing.private ? work.project_id : randomUUID(),
        url: importing.url,
        isPrivate: importing.url.startsWith('local:') || result.reachedInternalHost,
        reference: result.reference,
        snapshotId: randomUUID(),
        commit: result.commit,
      },
      report: result.report,
      entries: result.entries,
    });
  } catch (error) {
    const failure: BridgeFailure = error instanceof RepositoryImportFailure
      ? { code: error.code, message: error.publicMessage, ...(error.redirectUrl ? { redirectUrl: error.redirectUrl } : {}) }
      : { code: 'repository_unavailable', message: 'Il repository non è disponibile o non è leggibile.' };
    const redirected = importing.purpose === 'import' && failure.code === 'redirect_required' && failure.redirectUrl !== undefined;
    await finishImportWork(database, work, importing, lease, {
      status: redirected ? 'redirect_required' : 'failed',
      eventType: importing.purpose === 'update' ? 'repository_update_failed' : redirected ? 'repository_redirect_required' : 'repository_import_failed',
      now: now(),
      reference: importing.reference ?? undefined,
      failure,
    });
  }
}

function importLockKey(workId: string): string {
  return `mentat:repository-import:${workId}`;
}

export async function recoverInterruptedRepositoryImports(database: DatabaseConnection): Promise<void> {
  const running = await database.pool.query<{ id: string }>(
    `SELECT id FROM work_items WHERE work_type = 'import_repository' AND status = 'running' ORDER BY id`,
  );
  for (const { id } of running.rows) {
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        [importLockKey(id)],
      );
      if (lock.rows[0]?.acquired) {
        const recovered = await client.query(
          `UPDATE work_items SET status = 'accepted', queued_at = NULL, lease_token = NULL
           WHERE id = $1 AND work_type = 'import_repository' AND status = 'running' RETURNING id`,
          [id],
        );
        if (recovered.rowCount) {
          await client.query(`UPDATE repository_imports SET status = 'accepted' WHERE work_id = $1 AND status = 'running'`, [id]);
        }
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
  const directories = await readdir(tmpdir());
  const candidates = directories.flatMap((name) => {
    const match = /^mentat-repository-([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})-/i.exec(name);
    return match?.[1] ? [match[1]] : [];
  });
  if (candidates.length === 0) return;
  const abandoned = await database.pool.query<{ id: string }>(
    `SELECT work_id AS id FROM repository_imports WHERE status = 'cancelled' AND work_id = ANY($1::uuid[])
     UNION SELECT work_id FROM repository_import_leftovers WHERE work_id = ANY($1::uuid[])`,
    [candidates],
  );
  for (const { id } of abandoned.rows) {
    const prefix = `mentat-repository-${id}-`;
    const matching = directories.filter((name) => name.startsWith(prefix));
    if (matching.length === 0) continue;
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        [importLockKey(id)],
      );
      if (lock.rows[0]?.acquired) {
        for (const name of matching) await rm(join(tmpdir(), name), { recursive: true, force: true });
        await client.query('DELETE FROM repository_import_leftovers WHERE work_id = $1', [id]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

/** F23: the temporary directories of the imports of a deleted account (their rows went with it, so no recovery would find them). */
export async function removeRepositoryImportDirectories(workIds: readonly string[]): Promise<void> {
  if (workIds.length === 0) return;
  const prefixes = workIds.map((id) => `mentat-repository-${id}-`);
  for (const name of await readdir(tmpdir())) {
    if (prefixes.some((prefix) => name.startsWith(prefix))) await rm(join(tmpdir(), name), { recursive: true, force: true });
  }
}

export async function processRepositoryImport(database: DatabaseConnection, vault: CredentialVault, now: () => Date, workId: string): Promise<void> {
  const client = await database.pool.connect();
  let acquired = false;
  const cancellation = new AbortController();
  const onNotification = (notification: { channel: string; payload?: string }) => {
    if (notification.channel === 'repository_import_cancelled' && notification.payload === workId) cancellation.abort();
  };
  try {
    client.on('notification', onNotification);
    await client.query('LISTEN repository_import_cancelled');
    const lock = await client.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired',
      [importLockKey(workId)],
    );
    acquired = lock.rows[0]?.acquired === true;
    if (acquired) await processLockedRepositoryImport(database, vault, now, workId, undefined, cancellation.signal);
  } finally {
    try {
      await client.query('UNLISTEN repository_import_cancelled');
      client.off('notification', onNotification);
      if (acquired) await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [importLockKey(workId)]);
    } finally {
      client.release();
    }
  }
}

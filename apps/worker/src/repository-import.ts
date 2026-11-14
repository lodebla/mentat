import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLimits } from '../../../packages/instance/src/limits';
import { gitCapability } from '../../../packages/instance/src/capabilities';
import { EgressError, egressRequest, type HostPolicy } from '@mentat/egress';
import {
  DEFAULT_REPOSITORY_EXCLUSIONS,
  MAX_REPOSITORY_FILE_BYTES,
  importRepositoryContent,
  type IncludedRepositoryEntry,
  type RepositoryTreeEntry,
} from '@mentat/engine';
import type { ProjectSnapshot, RepositoryImportReport, RepositoryImportState, RepositoryReference } from '@mentat/contract';
import { appendProjectEvent, readProjectSessionFocus, type DatabaseConnection, type DatabaseEventListener } from '@mentat/db';
import { createRepositorySilenceTimer, type RepositoryTimer } from './repository-silence';
import { LocalRepositoryError, snapshotLocalRepository } from './local-repository';

const maximumPostBytes = 16 * 1024 * 1024;
const maximumTreeOutputBytes = 64 * 1024 * 1024;
const { repositoryMaxFiles: maximumRepositoryFiles, repositoryMaxTextBytes: maximumRepositoryTextBytes, repositoryMaxTransferBytes: maximumTransferredBytes, repositorySilenceMs } = readLimits();
const maximumBatchOutputBytes = Math.max(maximumTransferredBytes, maximumRepositoryTextBytes) + 64 * 1024 * 1024;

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
  readonly status: string;
  readonly username: string | null;
}

interface ProjectSnapshotRow {
  readonly id: string;
  readonly topic: string;
  readonly goal: ProjectSnapshot['goal'];
  readonly status: ProjectSnapshot['status'];
  readonly created_at: Date;
  readonly updated_at: Date;
  readonly source_id: string | null;
  readonly source_url: string | null;
  readonly source_private: boolean | null;
  readonly source_ref: string | null;
  readonly snapshot_id: string | null;
  readonly snapshot_commit: string | null;
  readonly snapshot_ref: string | null;
  readonly snapshot_created_at: Date | null;
  readonly snapshot_counts: RepositoryImportReport['counts'] | null;
  readonly snapshot_report: RepositoryImportReport | null;
  readonly import_id: string | null;
  readonly import_status: string | null;
  readonly import_url: string | null;
  readonly import_reference: string | null;
  readonly import_available_references: RepositoryReference[] | null;
  readonly import_redirect_url: string | null;
  readonly import_error_code: string | null;
  readonly import_message: string | null;
}

interface GitTreeRecord {
  readonly mode: string;
  readonly type: string;
  readonly objectId: string;
  readonly path: Buffer;
}


interface InternalGitHost {
  readonly host: string;
  readonly port: number;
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
  readonly failure: () => BridgeFailure | undefined;
  close(): Promise<void>;
}

function gitEnvironment(home: string): NodeJS.ProcessEnv {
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
  const configured = process.env.MENTAT_GIT_INTERNAL_HOSTS?.split(',').map((value) => value.trim()).filter(Boolean) ?? [];
  const hosts: InternalGitHost[] = [];
  for (const value of configured) {
    let url: URL;
    try {
      url = new URL(`https://${value}`);
    } catch {
      throw new RepositoryImportFailure('configuration_error', 'La configurazione degli host Git interni non è valida.');
    }
    if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new RepositoryImportFailure('configuration_error', 'La configurazione degli host Git interni non è valida.');
    }
    hosts.push({ host: url.host.toLowerCase(), port: Number(url.port || 443) });
  }
  return hosts;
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

async function streamResponseBody(
  body: NodeJS.ReadableStream & AsyncIterable<Uint8Array>,
  response: ServerResponse,
  addTransferredBytes: (count: number) => void,
): Promise<void> {
  for await (const chunk of body) {
    addTransferredBytes(chunk.byteLength);
    if (!response.write(chunk)) await once(response, 'drain');
  }
  response.end();
}

async function startGitBridge(repositoryUrl: string, timer?: RepositoryTimer, signal?: AbortSignal): Promise<GitBridge> {
  const allowedInternalHosts = parseInternalGitHosts();
  const egressPolicy = egressPolicyFor(repositoryUrl, allowedInternalHosts);
  const abortController = new AbortController();
  if (signal?.aborted) abortController.abort();
  else signal?.addEventListener('abort', () => abortController.abort(), { once: true });
  let remoteBase = repositoryUrl;
  let transferredBytes = 0;
  let bridgeFailure: BridgeFailure | undefined;
  let activeRequests = 0;
  const silenceTimer = createRepositorySilenceTimer(() => {
    bridgeFailure = { code: 'repository_silence', message: 'Il server Git non risponde. Riprova.' };
    abortController.abort();
  }, repositorySilenceMs, timer);

  const server = createServer((request, response) => {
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
        headers: () => headers,
      });
      remoteBase = repositoryBaseFromFinalUrl(remote.finalUrl);
      if (remote.status === 401 || remote.status === 403) {
        bridgeFailure = { code: 'remote_rejected', message: 'Il server Git ha rifiutato l’accesso al repository.' };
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
          throw new RepositoryImportFailure('repository_transfer_limit', 'Il repository è troppo grande da scaricare (oltre 1 GB). Le esclusioni non riducono il trasferimento.');
        }
      });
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
    failure: () => bridgeFailure,
    async close() {
      silenceTimer.clear();
      abortController.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function startLocalGitBridge(repositoryDirectory: string, environment: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<GitBridge> {
  let transferredBytes = 0;
  let failure: BridgeFailure | undefined;
  const children = new Set<ChildProcess>();
  const abort = () => { for (const child of children) child.kill('SIGKILL'); };
  signal?.addEventListener('abort', abort, { once: true });
  const count = (bytes: number) => {
    transferredBytes += bytes;
    if (transferredBytes > maximumTransferredBytes) {
      throw new RepositoryImportFailure('repository_transfer_limit', 'Il repository è troppo grande da scaricare (oltre 1 GB). Le esclusioni non riducono il trasferimento.');
    }
  };
  const server = createServer((request, response) => {
    void (async () => {
      signal?.throwIfAborted();
      const advertisement = request.method === 'GET' && (request.url ?? '').startsWith('/info/refs?service=git-upload-pack');
      const upload = request.method === 'POST' && request.url === '/git-upload-pack';
      if (!advertisement && !upload) { response.writeHead(404).end(); return; }
      const body = upload ? await readPostBody(request) : undefined;
      const child = spawn('git', ['-c', 'uploadpack.allowFilter=true', 'upload-pack', '--stateless-rpc',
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
    failure: () => failure,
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
  const result = await client.query<ProjectSnapshotRow>(
    `SELECT p.id, p.topic, p.goal, p.status, p.created_at, p.updated_at,
            source.id AS source_id, source.url AS source_url, source.ref AS source_ref, source.is_private AS source_private,
            snapshot.id AS snapshot_id, snapshot.commit_id AS snapshot_commit, snapshot.ref AS snapshot_ref,
            snapshot.created_at AS snapshot_created_at, snapshot.counts AS snapshot_counts,
            snapshot.import_report AS snapshot_report,
            latest.id AS import_id, latest.status AS import_status, latest.url AS import_url,
            latest.reference AS import_reference, latest.available_references AS import_available_references,
            latest.redirect_url AS import_redirect_url, latest.error_code AS import_error_code,
            latest.message AS import_message
     FROM projects p
     LEFT JOIN repository_sources source ON source.project_id = p.id AND source.account_id = p.account_id
     LEFT JOIN repository_snapshots snapshot ON snapshot.id = source.current_snapshot_id
       AND snapshot.account_id = source.account_id
     LEFT JOIN LATERAL (
       SELECT i.* FROM repository_imports i
       JOIN work_items import_work ON import_work.id = i.work_id
       WHERE i.project_id = p.id AND i.account_id = p.account_id
       ORDER BY i.accepted_at DESC, import_work.accepted_seq DESC LIMIT 1
     ) latest ON true
     WHERE p.id = $1 AND p.account_id = $2`,
    [projectId, accountId],
  );
  const row = result.rows[0];
  if (!row) throw new RepositoryImportFailure('project_missing', 'Il progetto non è disponibile.');
  const focus = await readProjectSessionFocus(client, projectId);

  const repositorySource = row.source_id && row.source_url && row.source_ref
    && row.snapshot_id && row.snapshot_commit && row.snapshot_ref
    && row.snapshot_created_at && row.snapshot_counts && row.snapshot_report
    ? {
        sourceId: row.source_id,
        url: row.source_url,
        isPrivate: row.source_private ?? false,
        ref: row.source_ref,
        snapshot: {
          snapshotId: row.snapshot_id,
          commit: row.snapshot_commit,
          ref: row.snapshot_ref,
          createdAt: row.snapshot_created_at.toISOString(),
          counts: row.snapshot_counts,
          importReport: row.snapshot_report,
        },
      }
    : null;
  const importStatuses: Record<string, RepositoryImportState['status']> = {
    accepted: 'importing',
    running: 'importing',
    awaiting_reference: 'awaiting_reference',
    redirect_required: 'redirect_required',
    failed: 'failed',
    completed: 'completed',
    cancelled: 'cancelled',
    replaced: 'failed',
  };
  const importStatus = row.import_status === null ? undefined : importStatuses[row.import_status];
  const repositoryImport = row.import_id && row.import_url && importStatus
    ? {
        status: importStatus,
        url: row.import_url,
        reference: row.import_reference,
        availableReferences: row.import_available_references ?? [],
        ...(row.import_redirect_url ? { redirectUrl: row.import_redirect_url } : {}),
        ...(row.import_error_code ? { errorCode: row.import_error_code } : {}),
        ...(row.import_message ? { message: row.import_message } : {}),
      }
    : null;
  return {
    projectId: row.id,
    topic: row.topic,
    goal: row.goal,
    status: row.status,
    focus: focus as ProjectSnapshot['focus'],
    asOfSeq: seq,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    repositorySource,
    repositoryImport,
  };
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
      `SELECT i.id, i.account_id, i.project_id, i.command_id, i.work_id, i.url, i.reference, i.available_references, i.status,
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
    readonly status: 'awaiting_reference' | 'completed' | 'failed' | 'redirect_required';
    readonly eventType: string;
    readonly now: Date;
    readonly reference?: string;
    readonly references?: readonly RepositoryReference[];
    readonly failure?: BridgeFailure;
    readonly report?: RepositoryImportReport;
    readonly source?: {
      readonly id: string;
      readonly url: string;
      readonly reference: string;
      readonly snapshotId: string;
      readonly commit: string;
      readonly report: RepositoryImportReport;
    };
    readonly entries?: readonly IncludedRepositoryEntry[];
  },
): Promise<void> {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const activeAccount = await client.query(
      'SELECT 1 FROM accounts WHERE id = $1 AND deactivated_at IS NULL FOR SHARE',
      [work.account_id],
    );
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
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [work.project_id, work.account_id]);
    if (project.rowCount === 0) {
      await client.query(`UPDATE work_items SET status = 'failed', completed_at = $2, outcome = $3::jsonb WHERE id = $1`, [work.id, outcome.now, JSON.stringify({ status: 'failed', reason: 'project_missing' })]);
      await client.query('COMMIT');
      return;
    }

    let sourceId: string | undefined;
    let snapshotId: string | undefined;
    if (outcome.source && outcome.report && outcome.entries) {
      sourceId = outcome.source.id;
      snapshotId = outcome.source.snapshotId;
      await client.query(
        `INSERT INTO repository_sources (id, account_id, project_id, url, ref, current_snapshot_id, created_at, is_private)
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $7)`,
        [sourceId, work.account_id, work.project_id, outcome.source.url, outcome.source.reference, outcome.now,
          outcome.source.url.startsWith('local:') || parseInternalGitHosts().some((host) => host.host === new URL(outcome.source!.url).host.toLowerCase())],
      );
      await client.query(
        `INSERT INTO repository_snapshots
           (id, source_id, account_id, project_id, commit_id, ref, counts, import_report, excluded_paths, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10)`,
        [snapshotId, sourceId, work.account_id, work.project_id, outcome.source.commit, outcome.source.reference,
          JSON.stringify(outcome.report.counts), JSON.stringify(outcome.report), JSON.stringify(DEFAULT_REPOSITORY_EXCLUSIONS), outcome.now],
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
      await client.query('UPDATE repository_sources SET current_snapshot_id = $2 WHERE id = $1', [sourceId, snapshotId]);
    }

    await client.query(
      `UPDATE repository_imports
       SET status = $2, reference = COALESCE($3, reference), available_references = $4::jsonb,
           redirect_url = $5, error_code = $6, message = $7, updated_at = $8, completed_at = $8
       WHERE id = $1`,
      [importing.id, outcome.status, outcome.reference ?? null, JSON.stringify(outcome.references ?? importing.available_references),
        outcome.failure?.redirectUrl ?? null, outcome.failure?.code ?? null, outcome.failure?.message ?? null, outcome.now],
    );
    await client.query('UPDATE projects SET updated_at = $2 WHERE id = $1', [work.project_id, outcome.now]);
    const nextSequence = await client.query<{ seq: number }>(
      'SELECT COALESCE(max(seq), 0) + 1 AS seq FROM project_events WHERE project_id = $1',
      [work.project_id],
    );
    const seq = Number(nextSequence.rows[0]?.seq ?? 1);
    const data = await readProjectSnapshot(client, work.project_id, work.account_id, seq);
    const event = await appendProjectEvent(client, {
      projectId: work.project_id,
      type: outcome.eventType,
      now: outcome.now,
      causedBy: work.command_id,
      refs: { projectId: work.project_id, repositoryImportId: importing.id, workId: work.id, ...(sourceId ? { sourceId } : {}), ...(snapshotId ? { snapshotId } : {}) },
      data,
    });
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

async function performImport(importing: ImportRow, timer?: RepositoryTimer, signal?: AbortSignal): Promise<
  | { readonly status: 'awaiting_reference'; readonly references: readonly RepositoryReference[] }
  | { readonly status: 'completed'; readonly reference: string; readonly commit: string; readonly report: RepositoryImportReport; readonly entries: readonly IncludedRepositoryEntry[] }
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
    let requested = importing.reference;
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
      bridge = await startLocalGitBridge(localSource, environment, signal);
      sourceUrl = bridge.url;
    } else {
      bridge = await startGitBridge(importing.url, timer, signal);
      sourceUrl = bridge.url;
    }
    const remoteRefsOutput = await runGit(['ls-remote', '--heads', '--tags', sourceUrl], environment);
    const bridgeFailure = bridge?.failure();
    if (bridgeFailure) throw new RepositoryImportFailure(bridgeFailure.code, bridgeFailure.message, bridgeFailure.redirectUrl);
    const references = parseReferences(remoteRefsOutput);
    if (references.length === 0 && !requested?.match(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)) {
      throw new RepositoryImportFailure('no_references', 'Il repository non pubblica branch o tag importabili.');
    }
    const selected = resolveRequestedReference(requested, references);
    if (selected.choices) return { status: 'awaiting_reference', references: selected.choices };
    if (!selected.selected) {
      throw new RepositoryImportFailure('reference_not_found', 'Scegli un branch, un tag o un commit disponibile.');
    }
    const fullReference = selected.selected;
    await runGit([
      '-C', repositoryDirectory,
      'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules', '--filter=blob:limit=1000000',
      sourceUrl, fullReference,
    ], environment);
    const fetchFailure = bridge?.failure();
    if (fetchFailure) throw new RepositoryImportFailure(fetchFailure.code, fetchFailure.message, fetchFailure.redirectUrl);
    const commitOutput = await runGit(['-C', repositoryDirectory, 'rev-parse', 'FETCH_HEAD^{commit}'], environment);
    const commit = commitOutput.toString('ascii').trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
      throw new RepositoryImportFailure('repository_unavailable', 'Il commit richiesto non è disponibile.');
    }
    const tree = await loadRepositoryTree(repositoryDirectory, commit, environment);
    const content = importRepositoryContent(tree);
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
      reference: fullReference,
      commit,
      report: {
        counts: content.counts,
        excluded: content.excluded,
        excludedByReason: content.excludedByReason,
      },
      entries: content.included,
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
  now: () => Date,
  workId: string,
  timer?: RepositoryTimer,
  signal?: AbortSignal,
): Promise<void> {
  const start = await startImportWork(database, workId, now());
  if (!start) return;
  const { work, importing, lease } = start;
  try {
    const result = await performImport(importing, timer, signal);
    if (result.status === 'awaiting_reference') {
      await finishImportWork(database, work, importing, lease, {
        status: 'awaiting_reference',
        eventType: 'repository_reference_selection_required',
        now: now(),
        references: result.references,
      });
      return;
    }
    const sourceId = randomUUID();
    const snapshotId = randomUUID();
    await finishImportWork(database, work, importing, lease, {
      status: 'completed',
      eventType: 'repository_import_succeeded',
      now: now(),
      reference: result.reference,
      source: {
        id: sourceId,
        url: importing.url,
        reference: result.reference,
        snapshotId,
        commit: result.commit,
        report: result.report,
      },
      report: result.report,
      entries: result.entries,
    });
  } catch (error) {
    const failure: BridgeFailure = error instanceof RepositoryImportFailure
      ? { code: error.code, message: error.publicMessage, ...(error.redirectUrl ? { redirectUrl: error.redirectUrl } : {}) }
      : { code: 'repository_unavailable', message: 'Il repository non è disponibile o non è leggibile.' };
    const redirected = failure.code === 'redirect_required' && failure.redirectUrl !== undefined;
    await finishImportWork(database, work, importing, lease, {
      status: redirected ? 'redirect_required' : 'failed',
      eventType: redirected ? 'repository_redirect_required' : 'repository_import_failed',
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
    `SELECT work_id AS id FROM repository_imports WHERE status = 'cancelled' AND work_id = ANY($1::uuid[])`,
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

export async function processRepositoryImport(database: DatabaseConnection, now: () => Date, workId: string): Promise<void> {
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
    if (acquired) await processLockedRepositoryImport(database, now, workId, undefined, cancellation.signal);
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

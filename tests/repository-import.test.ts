import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, invalidateAccountRepositoryImports } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let cookie = '';
let fixtureDirectory: string;
let certificate: string;
let fixture: Server;
let redirectedFixture: Server;
let redirectedPort = 0;
let redirectedAuthorization: string | null | undefined;
let repositoryUrl: string;
let repositoryCommit: string;
let redirectPath: string | null = null;
let fixtureProtocol = 'version=0';
let advertisementRace: (() => void) | undefined;
let redirectTarget: string | null = null;
let expectedAuthorization: string | null = null;
let authorizationSeen: string[] = [];
let fixtureRequests = 0;
let heldImport: { readonly entered: { resolve(): void }; readonly release: { readonly promise: Promise<void>; resolve(): void }; readonly closed?: { resolve(): void } } | null = null;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function clientAtCurrentAddress(): MentatClient {
  if (!environment.baseUrl) throw new Error('The test web server is not running.');
  return new MentatClient({ baseUrl: environment.baseUrl, fetch: authenticatedFetch });
}

function git(args: readonly string[], cwd: string, env: NodeJS.ProcessEnv = process.env): Buffer {
  return execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
}

function packet(payload: string): Buffer {
  const bytes = Buffer.from(payload);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes]);
}

async function waitForSseEvent(response: Response, controller: AbortController, eventName: string): Promise<string> {
  if (!response.body) throw new Error('The SSE response has no body.');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  const marker = `event: ${eventName}`;
  const deadline = Date.now() + 15_000;
  try {
    while (Date.now() < deadline) {
      const next = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`Timed out waiting for ${eventName}.`)), Math.max(1, deadline - Date.now()))),
      ]);
      if (next.done) break;
      transcript += decoder.decode(next.value, { stream: true });
      if (transcript.includes(marker)) return transcript;
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
  throw new Error(`The ${eventName} event was not received. Stream: ${transcript}`);
}

async function awaitProjectEvent(projectId: string, after: number, eventName: string): Promise<string> {
  if (!environment.baseUrl) throw new Error('The test web server did not start.');
  const controller = new AbortController();
  const response = await authenticatedFetch(
    `${environment.baseUrl}/api/projects/${projectId}/events?after=${after}`,
    { signal: controller.signal },
  );
  return waitForSseEvent(response, controller, eventName);
}

beforeAll(async () => {
  fixtureDirectory = mkdtempSync(join(tmpdir(), 'mentat-repository-import-'));
  const keyPath = join(fixtureDirectory, 'key.pem');
  const certificatePath = join(fixtureDirectory, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
    '-addext', 'subjectAltName=IP:127.0.0.1,IP:127.0.0.2', '-keyout', keyPath, '-out', certificatePath,
  ], { stdio: 'ignore' });
  certificate = readFileSync(certificatePath, 'utf8');

  const source = join(fixtureDirectory, 'source');
  const bare = join(fixtureDirectory, 'repository.git');
  mkdirSync(source);
  git(['init', '--bare', bare], fixtureDirectory);
  git(['init', source], fixtureDirectory);
  git(['config', 'user.email', 'repository@example.test'], source);
  git(['config', 'user.name', 'Repository fixture'], source);
  mkdirSync(join(source, 'node_modules', 'generated'), { recursive: true });
  writeFileSync(join(source, 'README.md'), 'Repository fixture\n');
  writeFileSync(join(source, 'node_modules', 'generated', 'bundle.js'), 'must be excluded\n');
  git(['add', '.'], source);
  git(['commit', '-m', 'Initial fixture'], source);
  git(['branch', '-M', 'main'], source);
  git(['remote', 'add', 'origin', bare], source);
  git(['push', 'origin', 'main'], source);
  git(['branch', 'release/main'], source);
  git(['branch', 'release/isolated'], source);
  git(['push', 'origin', 'refs/heads/release/main', 'refs/heads/release/isolated'], source);
  git(['tag', 'main'], source);
  git(['push', 'origin', 'refs/tags/main'], source);
  git(['tag', 'v1.0'], source);
  git(['push', 'origin', 'refs/tags/v1.0'], source);
  repositoryCommit = git(['rev-parse', 'refs/heads/main'], bare).toString('utf8').trim();
  git(['-C', bare, 'config', 'uploadpack.allowFilter', 'true'], fixtureDirectory);

  fixture = createServer({ key: readFileSync(keyPath), cert: certificate }, (request, response) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const pathname = request.url ?? '';
      fixtureRequests += 1;
      const holdsHere = pathname.startsWith('/held.git/') || pathname.startsWith('/private-held.git/')
        || (pathname.startsWith('/held-pack.git/') && request.method === 'POST');
      if (holdsHere && heldImport) {
        response.once('close', () => heldImport?.closed?.resolve());
        heldImport.entered.resolve();
        await heldImport.release.promise;
      }
      if (pathname.startsWith('/forbidden.git/')) {
        response.writeHead(403).end();
        return;
      }
      if (pathname.startsWith('/private.git/') || pathname.startsWith('/private-held.git/')) {
        authorizationSeen.push(request.headers.authorization ?? '');
        if (request.headers.authorization !== expectedAuthorization) {
          response.writeHead(401).end();
          return;
        }
      }
      if (redirectPath === pathname && redirectTarget !== null) {
        response.writeHead(302, { location: redirectTarget }).end();
        return;
      }
      if (pathname.startsWith('/silent.git/')) return;
      if (pathname.startsWith('/unavailable.git/')) {
        response.writeHead(503).end();
        return;
      }
      if (request.method === 'GET' && pathname.includes('/info/refs?service=git-upload-pack')) {
        if (pathname.startsWith('/race.git/')) advertisementRace?.();
        const protocolHeader = request.headers['git-protocol'];
        const protocol = (Array.isArray(protocolHeader) ? protocolHeader[0] : protocolHeader) ?? 'version=0';
        fixtureProtocol = protocol;
        const advertisement = git(
          ['upload-pack', '--stateless-rpc', '--advertise-refs', bare],
          fixtureDirectory,
          { ...process.env, GIT_PROTOCOL: protocol },
        );
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
        const body = protocol === 'version=2'
          ? advertisement
          : Buffer.concat([packet('# service=git-upload-pack\n'), Buffer.from('0000'), advertisement]);
        if (pathname.startsWith('/slow.git/')) {
          // Real timed chunks exercise the worker's silence timer across processes.
          let offset = 0;
          const timer = setInterval(() => {
            if (offset === 6 || response.destroyed) {
              clearInterval(timer);
              if (!response.destroyed) response.end(body.subarray(offset));
            } else {
              response.write(body.subarray(offset, offset + 1));
              offset += 1;
            }
          }, 150);
        } else {
          response.end(body);
        }
        return;
      }
      if (request.method === 'POST' && pathname.endsWith('/git-upload-pack')) {
        const result = execFileSync('git', ['upload-pack', '--stateless-rpc', bare], {
          cwd: fixtureDirectory,
          input: Buffer.concat(chunks),
          env: { ...process.env, GIT_PROTOCOL: fixtureProtocol },
          maxBuffer: 16 * 1024 * 1024,
        });
        response.writeHead(200, { 'content-type': 'application/x-git-upload-pack-result' });
        response.end(result);
        return;
      }
      response.writeHead(404).end();
    })().catch(() => {
      response.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => fixture.listen(0, '0.0.0.0', resolve));
  redirectedFixture = createServer({ key: readFileSync(keyPath), cert: certificate }, (request, response) => {
    redirectedAuthorization = request.headers.authorization;
    response.writeHead(401).end();
  });
  const redirectedListening = Promise.withResolvers<void>();
  redirectedFixture.listen(0, '127.0.0.1', redirectedListening.resolve);
  await redirectedListening.promise;
  redirectedPort = (redirectedFixture.address() as AddressInfo).port;
  const port = (fixture.address() as AddressInfo).port;
  repositoryUrl = `https://127.0.0.1:${port}/repository.git`;
  process.env.MENTAT_GIT_INTERNAL_HOSTS = `127.0.0.1:${port},127.0.0.2:${port},127.0.0.1:${redirectedPort}`;
  process.env.NODE_EXTRA_CA_CERTS = certificatePath;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
}, 90_000);

afterAll(async () => {
  await environment?.close();
  await new Promise((resolve) => fixture?.close(resolve));
  const redirectedClosed = Promise.withResolvers<void>();
  redirectedFixture.close(() => redirectedClosed.resolve());
  await redirectedClosed.promise;
  delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
  delete process.env.NODE_EXTRA_CA_CERTS;
  if (fixtureDirectory) rmSync(fixtureDirectory, { recursive: true, force: true });
}, 30_000);

describe('repository import public API', () => {
  it('imports one immutable revision through a real API, Postgres, and worker, then reads its report from the project snapshot', async () => {
    const code = await createBootstrapCode(environment);
    const client = clientAtCurrentAddress();
    const account = await client.bootstrap({ code, email: 'repository@example.test', password: 'a-long-test-password', birthYear: 1990 });
    if ('message' in account) throw new Error(account.message);
    const createReceipt = await client.createProject({
      commandId: newCommandId(),
      topic: 'Repository import',
      goal: { expectedKnowledge: 'How the repository is structured.', expectedCapabilities: 'Find the source files.' },
    });
    await awaitProjectEvent(createReceipt.projectId, createReceipt.seq - 1, 'project_created');
    await expect(client.importRepository(createReceipt.projectId, {
      commandId: newCommandId(),
      url: 'http://example.test/repository.git',
    })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    await expect(client.importRepository(createReceipt.projectId, {
      commandId: newCommandId(),
      url: 'https://learner:secret@example.test/repository.git',
    })).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const sameHostRedirectUrl = repositoryUrl.replace('/repository.git', '/redirect-same.git');
    redirectPath = '/redirect-same.git/info/refs?service=git-upload-pack';
    redirectTarget = '/repository.git/info/refs?service=git-upload-pack';
    const discovery = await client.importRepository(createReceipt.projectId, {
      commandId: newCommandId(),
      url: sameHostRedirectUrl,
      reference: 'main',
    });
    await awaitProjectEvent(createReceipt.projectId, discovery.seq, 'repository_reference_selection_required');
    const discovered = await client.getProject(createReceipt.projectId);
    expect(discovered.repositorySource).toBeNull();
    expect(discovered.repositoryImport).toMatchObject({
      status: 'awaiting_reference',
      availableReferences: [
        { name: 'refs/heads/main' },
        { name: 'refs/tags/main' },
      ],
    });

    const selected = await client.importRepository(createReceipt.projectId, {
      commandId: newCommandId(),
      url: sameHostRedirectUrl,
      reference: 'refs/heads/main',
    });
    const successStream = await awaitProjectEvent(createReceipt.projectId, selected.seq, 'repository_import_succeeded');
    const snapshot = await client.getProject(createReceipt.projectId);
    const successData = successStream.split('\n\n').find((frame) => frame.includes('event: repository_import_succeeded'))
      ?.split('\n').find((line) => line.startsWith('data: '));
    if (!successData) throw new Error('Missing import success payload.');
    const successEvent: unknown = JSON.parse(successData.slice(6));
    if (!successEvent || typeof successEvent !== 'object' || !('data' in successEvent)) {
      throw new Error('Invalid import success payload.');
    }
    expect(successEvent.data).toEqual(snapshot);
    const history = await client.getProjectEventHistory(createReceipt.projectId);
    const accepted = history.events.find((event) => event.type === 'repository_import_accepted' && event.causedBy === selected.commandId);
    expect(accepted?.data).toMatchObject({ exercisePreparations: [] });
    expect(snapshot.repositoryImport).toMatchObject({ status: 'completed' });
    expect(snapshot.repositorySource).toMatchObject({
      url: sameHostRedirectUrl,
      isPrivate: true,
      ref: 'refs/heads/main',
      snapshot: {
        commit: expect.stringMatching(/^[0-9a-f]{40}$/),
        counts: { files: 1, bytes: Buffer.byteLength('Repository fixture\n'), excluded: 1 },
        importReport: { excluded: [{ path: 'node_modules', reason: 'excluded-directory' }] },
      },
    });
    const report = await client.getRepositoryImportReport(createReceipt.projectId, 'excluded-directory');
    expect(report.entries).toEqual([{ path: 'node_modules', reason: 'excluded-directory' }]);
    await expect(client.readRepositoryFile(createReceipt.projectId, 'README.md')).resolves.toMatchObject({
      path: 'README.md',
      kind: 'file',
      content: 'Repository fixture\n',
    });

    const retried = await client.importRepository(createReceipt.projectId, {
      commandId: selected.commandId,
      url: sameHostRedirectUrl,
      reference: 'refs/heads/main',
    });
    expect(retried).toEqual(selected);
    await expect(client.getProject(createReceipt.projectId)).resolves.toMatchObject({
      repositorySource: { snapshot: { snapshotId: snapshot.repositorySource?.snapshot.snapshotId } },
    });
    await expect(client.importRepository(createReceipt.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl,
    })).rejects.toMatchObject({ status: 409, code: 'conflict' });

    const ownerCookie = cookie;
    const otherAccount = await client.createAccount({
      email: 'repository-other@example.test',
      password: 'another-long-test-password',
      birthYear: 1991,
    });
    cookie = '';
    const otherClient = clientAtCurrentAddress();
    await otherClient.login({ identifier: otherAccount.email, password: 'another-long-test-password' });
    const otherProject = await otherClient.createProject({
      commandId: newCommandId(),
      topic: 'Second account repository',
      goal: { expectedKnowledge: 'How account scoping works.', expectedCapabilities: 'Read only my repository.' },
    });
    await awaitProjectEvent(otherProject.projectId, otherProject.seq - 1, 'project_created');
    const otherImport = await otherClient.importRepository(otherProject.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl,
      reference: 'refs/tags/main',
    });
    await awaitProjectEvent(otherProject.projectId, otherImport.seq, 'repository_import_succeeded');
    await expect(otherClient.getProject(otherProject.projectId)).resolves.toMatchObject({
      repositorySource: { ref: 'refs/tags/main' },
    });
    await expect(otherClient.readRepositoryFile(otherProject.projectId, 'README.md')).resolves.toMatchObject({
      content: 'Repository fixture\n',
    });
    await expect(otherClient.getProject(createReceipt.projectId)).rejects.toMatchObject({ status: 404 });
    cookie = ownerCookie;
    await expect(client.getProject(otherProject.projectId)).rejects.toMatchObject({ status: 404 });
    const commitProject = await client.createProject({
      commandId: newCommandId(),
      topic: 'Repository commit reference',
      goal: { expectedKnowledge: 'How commit references are saved.', expectedCapabilities: 'Read an immutable revision.' },
    });
    await awaitProjectEvent(commitProject.projectId, commitProject.seq - 1, 'project_created');
    const commitImport = await client.importRepository(commitProject.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl,
      reference: repositoryCommit,
    });
    await awaitProjectEvent(commitProject.projectId, commitImport.seq, 'repository_import_succeeded');
    await expect(client.getProject(commitProject.projectId)).resolves.toMatchObject({
      repositorySource: { ref: repositoryCommit, snapshot: { commit: repositoryCommit } },
    });

    const redirectProject = await client.createProject({
      commandId: newCommandId(),
      topic: 'Repository moved',
      goal: { expectedKnowledge: 'How a Git redirect works.', expectedCapabilities: 'Choose a new URL explicitly.' },
    });
    await awaitProjectEvent(redirectProject.projectId, redirectProject.seq - 1, 'project_created');
    redirectPath = '/redirect-cross.git/info/refs?service=git-upload-pack';
    redirectTarget = repositoryUrl.replace('127.0.0.1', '127.0.0.2') + '/info/refs?service=git-upload-pack';
    const moved = await client.importRepository(redirectProject.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl.replace('/repository.git', '/redirect-cross.git'),
    });
    await awaitProjectEvent(redirectProject.projectId, moved.seq, 'repository_redirect_required');
    const redirected = await client.getProject(redirectProject.projectId);
    expect(redirected.status).toBe('ready');
    expect(redirected.repositorySource).toBeNull();
    expect(redirected.repositoryImport).toMatchObject({
      status: 'redirect_required',
      redirectUrl: repositoryUrl.replace('127.0.0.1', '127.0.0.2'),
    });
    await expect(client.getRepositoryImportReport(redirectProject.projectId)).rejects.toMatchObject({ status: 404 });
    redirectPath = null;
    redirectTarget = null;
    const followed = await client.importRepository(redirectProject.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl.replace('127.0.0.1', '127.0.0.2'),
      reference: 'refs/heads/main',
    });
    await awaitProjectEvent(redirectProject.projectId, followed.seq, 'repository_import_succeeded');
    await expect(client.readRepositoryFile(redirectProject.projectId, 'README.md')).resolves.toMatchObject({
      content: 'Repository fixture\n',
    });
    expect(await environment.runCli(['erase', '--project', redirectProject.projectId])).toBe('Project erased.');
    const nestedProject = await client.createProject({
      commandId: newCommandId(), topic: 'Nested repository reference',
      goal: { expectedKnowledge: 'Select the exact reference.', expectedCapabilities: 'Reject a suffix-only match.' },
    });
    await awaitProjectEvent(nestedProject.projectId, nestedProject.seq - 1, 'project_created');
    const nestedImport = await client.importRepository(nestedProject.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'isolated',
    });
    await awaitProjectEvent(nestedProject.projectId, nestedImport.seq, 'repository_import_failed');
    const longRedirectProject = await client.createProject({
      commandId: newCommandId(), topic: 'Oversized repository redirect',
      goal: { expectedKnowledge: 'Handle remote redirects.', expectedCapabilities: 'Keep the project readable.' },
    });
    await awaitProjectEvent(longRedirectProject.projectId, longRedirectProject.seq - 1, 'project_created');
    redirectPath = '/redirect-long.git/info/refs?service=git-upload-pack';
    redirectTarget = `https://moved.example.test/${'x'.repeat(2500)}/info/refs?service=git-upload-pack`;
    const longRedirect = await client.importRepository(longRedirectProject.projectId, {
      commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/redirect-long.git'),
    });
    await awaitProjectEvent(longRedirectProject.projectId, longRedirect.seq, 'repository_import_failed');
    await expect(client.getProject(longRedirectProject.projectId)).resolves.toMatchObject({
      repositoryImport: { status: 'failed' },
    });
    redirectPath = null;
    redirectTarget = null;
    const failedProject = await client.createProject({
      commandId: newCommandId(),
      topic: 'Repository unavailable',
      goal: { expectedKnowledge: 'Why an import can fail.', expectedCapabilities: 'Keep the source unavailable until a successful import.' },
    });
    await awaitProjectEvent(failedProject.projectId, failedProject.seq - 1, 'project_created');
    const failure = await client.importRepository(failedProject.projectId, {
      commandId: newCommandId(),
      url: repositoryUrl.replace('/repository.git', '/unavailable.git'),
    });
    await awaitProjectEvent(failedProject.projectId, failure.seq, 'repository_import_failed');
    await expect(client.getProject(failedProject.projectId)).resolves.toMatchObject({
      status: 'ready',
      repositorySource: null,
      repositoryImport: { status: 'failed', message: expect.any(String) },
    });
    const failureHistory = await client.getProjectEventHistory(failedProject.projectId);
    expect(failureHistory.events.map((event) => event.type)).toEqual([
      'project_creation_accepted',
      'project_created',
      'repository_import_accepted',
      'repository_import_failed',
    ]);
    const source = join(fixtureDirectory, 'source');
    writeFileSync(join(source, 'README.md'), 'Repository fixture changed\n');
    git(['add', 'README.md'], source);
    git(['commit', '-m', 'Update fixture after import'], source);
    git(['push', 'origin', 'refs/heads/main'], source);
    await expect(client.readRepositoryFile(createReceipt.projectId, 'README.md')).resolves.toMatchObject({
      content: 'Repository fixture\n',
    });
    await expect(client.getProject(createReceipt.projectId)).resolves.toMatchObject({
      repositorySource: { snapshot: { commit: repositoryCommit } },
    });
    if (!environment.baseUrl) throw new Error('The test web server did not start.');
    const archiveController = new AbortController();
    const archiveResponse = await authenticatedFetch(
      `${environment.baseUrl}/api/projects/${createReceipt.projectId}/events?after=${(await client.getProject(createReceipt.projectId)).asOfSeq}`,
      { signal: archiveController.signal },
    );
    expect(archiveResponse.status).toBe(200);
    const archiveEventPromise = waitForSseEvent(archiveResponse, archiveController, 'project_archived');
    const archived = await client.archiveProject(createReceipt.projectId, { commandId: newCommandId() });
    const archiveTranscript = await archiveEventPromise;
    const archiveEventLine = archiveTranscript.split('\n').find((line) => line.startsWith('data: '));
    if (!archiveEventLine) throw new Error('The project archive stream did not contain event data.');
    expect(JSON.parse(archiveEventLine.slice('data: '.length))).toMatchObject({
      type: 'project_archived',
      data: {
        archivedAt: archived.lifecycle.occurredAt,
        repositorySource: { ref: 'refs/heads/main', snapshot: { commit: repositoryCommit } },
        repositoryImport: { status: 'completed' },
      },
    });
    await expect(client.getProject(createReceipt.projectId, { includeArchived: true })).resolves.toMatchObject({
      archivedAt: archived.lifecycle.occurredAt,
      repositorySource: { ref: 'refs/heads/main', snapshot: { commit: repositoryCommit } },
      repositoryImport: { status: 'completed' },
    });
    await expect(client.readRepositoryFile(createReceipt.projectId, 'README.md')).rejects.toMatchObject({ status: 404 });
    await expect(client.getRepositoryImportReport(createReceipt.projectId)).rejects.toMatchObject({ status: 404 });
    const archivedEmpty = await client.createProject({
      commandId: newCommandId(), topic: 'Archived empty repository',
      goal: { expectedKnowledge: 'Archive an empty project.', expectedCapabilities: 'Keep it inactive.' },
    });
    await awaitProjectEvent(archivedEmpty.projectId, archivedEmpty.seq - 1, 'project_created');
    await client.archiveProject(archivedEmpty.projectId, { commandId: newCommandId() });
    await expect(client.importRepository(archivedEmpty.projectId, {
      commandId: newCommandId(), url: repositoryUrl,
    })).rejects.toMatchObject({ status: 409, details: { conflictType: 'project_archived' } });
    const archivedHistory = await client.getProjectEventHistory(createReceipt.projectId, undefined, 50, { includeArchived: true });
    expect(archivedHistory.events.find((event) => event.type === 'project_archived')).toMatchObject({
      data: {
        archivedAt: archived.lifecycle.occurredAt,
        repositorySource: { ref: 'refs/heads/main', snapshot: { commit: repositoryCommit } },
      },
    });
    const database = createDatabase(environment.databaseUrl);
    try {
      expect(await environment.runCli(['erase', '--project', createReceipt.projectId])).toBe('Project erased.');
      await expect(client.readRepositoryFile(commitProject.projectId, 'README.md')).resolves.toMatchObject({
        content: 'Repository fixture\n',
      });
      let stored = await database.pool.query(
        'SELECT content, search_text FROM repository_contents WHERE account_id = $1',
        [account.accountId],
      );
      expect(stored.rows.map((row) => Buffer.from(row.content).toString())).toContain('Repository fixture\n');
      expect(stored.rows.map((row) => row.search_text)).toContain('Repository fixture\n');
      expect(await environment.runCli(['erase', '--project', commitProject.projectId])).toBe('Project erased.');
      stored = await database.pool.query('SELECT content, search_text FROM repository_contents WHERE account_id = $1', [account.accountId]);
      expect(stored.rows).toEqual([]);
      cookie = '';
      await otherClient.login({ identifier: otherAccount.email, password: 'another-long-test-password' });
      await expect(otherClient.readRepositoryFile(otherProject.projectId, 'README.md')).resolves.toMatchObject({
        content: 'Repository fixture\n',
      });
    } finally {
      await database.pool.end();
    }
  }, 90_000);

  it('cancels a running import without publishing it and rejects concurrent imports', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-cancel@example.test',
        password: 'a-long-cancel-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Cancelled repository import',
      goal: { expectedKnowledge: 'Understand cancellation.', expectedCapabilities: 'Stop an import.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const commands = [
        { commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main' },
        { commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main' },
      ];
      const results = await Promise.allSettled(commands.map((command) => client.importRepository(project.projectId, command)));
      const acceptedIndex = results.findIndex((result) => result.status === 'fulfilled');
      expect(acceptedIndex).toBeGreaterThanOrEqual(0);
      expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409, code: 'conflict' } });
      const result = results[acceptedIndex];
      const command = commands[acceptedIndex];
      if (!command || !result || result.status !== 'fulfilled') throw new Error('No import accepted.');
      const receipt = result.value;
      await gate.entered.promise;
      const progress = await awaitProjectEvent(project.projectId, receipt.seq, 'provisional');
      expect(progress).toContain('"kind":"work_progress"');
      expect(progress).toContain(`"workId":"${receipt.workId}"`);
      expect(await client.importRepository(project.projectId, command)).toEqual(receipt);
      await expect(client.importRepository(project.projectId, { ...command, commandId: newCommandId() }))
        .rejects.toMatchObject({ status: 409, code: 'conflict' });
      const cancel = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/commands/cancel_repository_import`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: newCommandId() }),
      });
      expect(cancel.status).toBe(200);
      await gate.closed.promise;
      await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_cancelled');
      expect(await client.getProject(project.projectId)).toMatchObject({
        repositorySource: null, repositoryImport: { status: 'cancelled' },
      });
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('FIXG17 #3: does not install a duplicate copy if the ref returns to the current SHA between announcement and fetch', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) await client.bootstrap({ code: await createBootstrapCode(environment), email: 'repository-race@example.test', password: 'a-long-race-password', birthYear: 1990 });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Repository ref race',
      goal: { expectedKnowledge: 'Understand commit pinning.', expectedCapabilities: 'Compare two fetches.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const request = await client.importRepository(project.projectId, { commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/race.git'), reference: 'refs/heads/main' });
    await awaitProjectEvent(project.projectId, request.seq, 'repository_import_succeeded');
    const before = (await client.getProject(project.projectId)).repositorySource!;
    const source = join(fixtureDirectory, 'source');
    const bare = join(fixtureDirectory, 'repository.git');
    writeFileSync(join(source, 'README.md'), 'Temporary branch tip\n');
    git(['add', '.'], source);
    git(['commit', '-m', 'Temporary branch tip'], source);
    git(['push', 'origin', 'refs/heads/main'], source);
    let advertisements = 0;
    advertisementRace = () => {
      if (++advertisements === 2) git(['update-ref', 'refs/heads/main', before.snapshot.commit], bare);
    };
    try {
      const update = await client.updateRepository(project.projectId, { commandId: newCommandId() });
      await awaitProjectEvent(project.projectId, update.seq, 'repository_update_completed');
      const after = await client.getProject(project.projectId);
      expect(advertisements).toBeGreaterThanOrEqual(2);
      expect(after.repositoryUpdate).toMatchObject({ status: 'up_to_date', newCommit: before.snapshot.commit });
      expect(after.repositorySource).toEqual(before);
    } finally {
      advertisementRace = undefined;
      git(['update-ref', 'refs/heads/main', before.snapshot.commit], bare);
      git(['reset', '--hard', before.snapshot.commit], source);
    }
  });

  it('invalidates active imports for account closure before a late result can publish', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-close@example.test',
        password: 'a-long-close-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const account = await client.getSession();
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Account closure during import',
      goal: { expectedKnowledge: 'Understand invalidation.', expectedCapabilities: 'Discard late results.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    heldImport = gate;
    const database = createDatabase(environment.databaseUrl);
    const connection = await database.pool.connect();
    try {
      await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      await connection.query('BEGIN');
      expect(await invalidateAccountRepositoryImports(connection, account.accountId, new Date())).toBe(1);
      await connection.query('COMMIT');
      await gate.closed.promise;
      expect(await client.getProject(project.projectId)).toMatchObject({ repositorySource: null, repositoryImport: { status: 'cancelled' } });
      const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
      expect(history.events.filter((event) => event.type === 'repository_import_succeeded')).toHaveLength(0);
    } finally {
      heldImport = null;
      gate.release.resolve();
      connection.release();
      await database.pool.end();
    }
  }, 90_000);

  it('does not recreate a project erased during a download', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-erasure@example.test',
        password: 'a-long-erasure-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Erasure during import',
      goal: { expectedKnowledge: 'Understand erasure.', expectedCapabilities: 'Discard late downloads.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      expect(await environment.runCli(['erase', '--project', project.projectId])).toBe('Project erased.');
      gate.release.resolve();
      await gate.closed.promise;
      await expect(client.getProject(project.projectId)).rejects.toMatchObject({ status: 404 });
      await expect(client.readRepositoryFile(project.projectId, 'README.md')).rejects.toMatchObject({ status: 404 });
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('blocks commands while an account is deactivated and resumes its import after reactivation', async () => {
    const previousCookie = cookie;
    const email = 'repository-deactivated@example.test';
    const password = 'a-long-deactivation-password';
    await environment.runCli(['create-test-account', '--email', email, '--password', password, '--birth-year', '1990']);
    cookie = '';
    const client = clientAtCurrentAddress();
    await client.login({ identifier: email, password });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Deactivated during import',
      goal: { expectedKnowledge: 'Understand deactivation.', expectedCapabilities: 'Resume pending work.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      expect(await environment.runCli(['deactivate-account', '--email', email])).toBe('Account deactivated.');
      await expect(client.importRepository(project.projectId, { commandId: newCommandId(), url: repositoryUrl }))
        .rejects.toMatchObject({ status: 401 });
      gate.release.resolve();
      await gate.closed.promise;
      heldImport = null;
      expect(await environment.runCli(['reactivate-account', '--email', email])).toBe('Account reactivated.');
      cookie = '';
      await client.login({ identifier: email, password });
      await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_succeeded');
      await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ path: 'README.md' });
    } finally {
      heldImport = null;
      gate.release.resolve();
      cookie = previousCookie;
    }
  }, 90_000);

  it('resumes one interrupted import after a worker restart', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-restart@example.test',
        password: 'a-long-restart-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Interrupted repository import',
      goal: { expectedKnowledge: 'Understand recovery.', expectedCapabilities: 'Resume the same import.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const command = { commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main' };
      const receipt = await client.importRepository(project.projectId, command);
      await gate.entered.promise;
      await environment.killWorkers();
      heldImport = null;
      gate.release.resolve();
      await environment.startWorker();
      await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_succeeded');
      expect(await client.importRepository(project.projectId, command)).toEqual(receipt);
      await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ path: 'README.md' });
      const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
      expect(history.events.filter((event) => event.type === 'repository_import_succeeded')).toHaveLength(1);
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('removes an abandoned temporary directory when an interrupted import is cancelled', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-cancel-restart@example.test',
        password: 'a-long-restart-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Cancel interrupted import',
      goal: { expectedKnowledge: 'Understand cleanup.', expectedCapabilities: 'Remove temporary resources.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      await environment.killWorkers();
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(true);
      await client.cancelRepositoryImport(project.projectId, { commandId: newCommandId() });
      heldImport = null;
      gate.release.resolve();
      await environment.startWorker();
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(false);
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('removes the temporary directory of an interrupted import when its project is erased', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-erase-restart@example.test',
        password: 'a-long-restart-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Erase interrupted import',
      goal: { expectedKnowledge: 'Understand erasure.', expectedCapabilities: 'Remove derived copies.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      await environment.killWorkers();
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(true);
      // The cascade takes the import row with the project: the directory must not depend on it to be found.
      expect(await environment.runCli(['erase', '--project', project.projectId])).toBe('Project erased.');
      heldImport = null;
      gate.release.resolve();
      await environment.startWorker();
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(false);
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('accepts one import for the same command sent concurrently', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-same-command@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Concurrent same command',
      goal: { expectedKnowledge: 'Understand idempotency.', expectedCapabilities: 'Import once.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const command = { commandId: newCommandId(), url: repositoryUrl, reference: 'refs/heads/main' };
    const receipts = await Promise.all([0, 1, 2].map(() => client.importRepository(project.projectId, command)));
    for (const receipt of receipts) expect(receipt).toEqual(receipts[0]);
    await awaitProjectEvent(project.projectId, receipts[0]!.seq, 'repository_import_succeeded');
    const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'repository_import_accepted')).toHaveLength(1);
    expect(history.events.filter((event) => event.type === 'repository_import_succeeded')).toHaveLength(1);
  }, 90_000);

  it('converges after a worker crash while the pack is being acquired', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-pack-crash@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Crash during pack',
      goal: { expectedKnowledge: 'Understand recovery.', expectedCapabilities: 'Resume the import.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/held-pack.git'), reference: 'refs/heads/main',
      });
      await gate.entered.promise;
      await environment.killWorkers();
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(true);
      heldImport = null;
      gate.release.resolve();
      await environment.startWorker();
      await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_succeeded');
      await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ path: 'README.md' });
      const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
      expect(history.events.filter((event) => event.type === 'repository_import_succeeded')).toHaveLength(1);
      expect(readdirSync(tmpdir()).some((name) => name.startsWith(`mentat-repository-${receipt.workId}-`))).toBe(false);
    } finally {
      heldImport = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('ignores a redelivered job after the import has committed', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-redelivery@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Redelivered import',
      goal: { expectedKnowledge: 'Understand delivery.', expectedCapabilities: 'Publish once.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_succeeded');
    const committed = await client.getProject(project.projectId);
    const database = createDatabase(environment.databaseUrl);
    try {
      // The queue delivers at least once: put the already processed job back as if it were redelivered.
      const requestsBefore = fixtureRequests;
      const redelivered = await database.pool.query<{ id: string }>(
        `UPDATE pgboss.job SET state = 'created', start_after = now()
         WHERE name = 'repository.import' AND data->>'workId' = $1 RETURNING id`,
        [receipt.workId],
      );
      const jobId = redelivered.rows[0]?.id;
      if (!jobId) throw new Error('The import job was not found in the queue.');
      await expect.poll(async () => (await database.pool.query<{ state: string }>('SELECT state FROM pgboss.job WHERE id = $1', [jobId])).rows[0]?.state,
        { timeout: 30_000 }).toBe('completed');
      // A redelivery of committed work neither contacts the Git server again nor publishes a second copy.
      const snapshots = await database.pool.query('SELECT 1 FROM repository_snapshots WHERE project_id = $1', [project.projectId]);
      expect(snapshots.rowCount).toBe(1);
      expect(fixtureRequests).toBe(requestsBefore);
    } finally {
      await database.pool.end();
    }
    const after = await client.getProject(project.projectId);
    expect(after.repositorySource?.snapshot.snapshotId).toBe(committed.repositorySource?.snapshot.snapshotId);
    expect(after.asOfSeq).toBe(committed.asOfSeq);
    const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'repository_import_succeeded')).toHaveLength(1);
  }, 90_000);

  it('imports a private source with its personal credential without exposing it in the snapshot', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-private@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Private repository',
      goal: { expectedKnowledge: 'Understand the code.', expectedCapabilities: 'Read a file.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const token = 'private-token-for-this-repository-4815';
    expectedAuthorization = `Basic ${Buffer.from(`git:${token}`).toString('base64')}`;
    authorizationSeen = [];
    try {
      await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token });
      const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/commands/import_repository`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private.git'), reference: repositoryCommit, private: true }),
      });
      expect(response.status).toBe(202);
      const receipt = await response.json() as { seq: number };
      const acceptedStream = await awaitProjectEvent(project.projectId, receipt.seq - 1, 'repository_import_accepted');
      expect(acceptedStream).toContain('"private":true');
      expect(acceptedStream).toContain('"lastFour":"4815"');
      expect(acceptedStream).not.toContain(token);
      const stream = await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_succeeded');
      const snapshot = await client.getProject(project.projectId);
      expect(snapshot.repositorySource?.snapshot.commit).toBe(repositoryCommit);
      expect(snapshot.repositorySource).toMatchObject({
        private: true, isPrivate: true, credential: { kind: 'git_token', lastFour: '4815', linkedAt: expect.any(String) },
      });
      expect(authorizationSeen.length).toBeGreaterThan(0);
      expect(authorizationSeen.every((value) => value === expectedAuthorization)).toBe(true);
      expect(JSON.stringify(snapshot) + stream).not.toContain(token);
      const disconnected = await client.disconnectGitCredential(project.projectId);
      expect(disconnected.message).toMatch(/Revocalo.*Git/);
      const disconnectedStream = await awaitProjectEvent(project.projectId, snapshot.asOfSeq, 'repository_credential_disconnected');
      const retained = await client.getProject(project.projectId);
      expect(retained.repositorySource).toMatchObject({ private: true, credential: null, snapshot: { commit: repositoryCommit } });
      expect(JSON.stringify(retained) + disconnectedStream).not.toContain(token);
      await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ content: 'Repository fixture\n' });
      await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token });
      const connectedStream = await awaitProjectEvent(project.projectId, retained.asOfSeq, 'repository_credential_connected');
      expect((await client.getProject(project.projectId)).repositorySource).toMatchObject({
        private: true, credential: { kind: 'git_token', lastFour: '4815' }, snapshot: { commit: repositoryCommit },
      });
      expect(connectedStream).not.toContain(token);
      expect(environment.logs).not.toContain(token);
    } finally {
      expectedAuthorization = null;
    }
  }, 90_000);

  it('never forwards a private token when a redirect changes port or host', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-private-redirect@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const token = 'private-token-for-redirect-8642';
    expectedAuthorization = `Basic ${Buffer.from(`git:${token}`).toString('base64')}`;
    redirectPath = '/private.git/info/refs?service=git-upload-pack';
    try {
      for (const change of ['port', 'host'] as const) {
        const project = await client.createProject({
          commandId: newCommandId(), topic: `Private redirect ${change}`,
          goal: { expectedKnowledge: 'Understand redirects.', expectedCapabilities: 'Keep credentials private.' },
        });
        await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
        await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token });
        redirectTarget = change === 'port'
          ? `https://127.0.0.1:${redirectedPort}/repository.git/info/refs?service=git-upload-pack`
          : repositoryUrl.replace('127.0.0.1', '127.0.0.2') + '/info/refs?service=git-upload-pack';
        redirectedAuthorization = null;
        const receipt = await client.importRepository(project.projectId, {
          commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private.git'),
          reference: 'refs/heads/main', private: true,
        });
        await awaitProjectEvent(project.projectId, receipt.seq, change === 'port' ? 'repository_import_failed' : 'repository_redirect_required');
        expect(redirectedAuthorization).toBe(change === 'port' ? undefined : null);
        if (change === 'host') {
          const movedUrl = repositoryUrl.replace('127.0.0.1', '127.0.0.2');
          expect((await client.getProject(project.projectId)).repositoryImport?.redirectUrl).toBe(movedUrl);
          const followed = await client.importRepository(project.projectId, {
            commandId: newCommandId(), url: movedUrl, reference: 'refs/heads/main', private: true,
          });
          await awaitProjectEvent(project.projectId, followed.seq, 'repository_import_failed');
          expect((await client.getProject(project.projectId)).repositoryImport).toMatchObject({ errorCode: 'credential_missing', credential: null });
          expect((await client.getGitCredentials()).some((item) => item.sourceId === project.projectId)).toBe(false);
        }
      }
    } finally {
      expectedAuthorization = null;
      redirectPath = null;
      redirectTarget = null;
    }
  }, 90_000);

  it('reports missing and unreadable private credentials as requiring reconnection', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-missing-credential@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Missing Git credential',
      goal: { expectedKnowledge: 'Understand the code.', expectedCapabilities: 'Read a file.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private.git'),
      reference: 'refs/heads/main', private: true,
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect((await client.getProject(project.projectId)).repositoryImport).toMatchObject({
      private: true, credential: null, errorCode: 'credential_missing', message: expect.stringContaining('da ricollegare'),
    });
    await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token: 'temporary-private-token-1234' });
    const masterKey = readFileSync(environment.masterKeyFile);
    try {
      writeFileSync(environment.masterKeyFile, 'invalid keyring');
      const retry = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private.git'),
        reference: 'refs/heads/main', private: true,
      });
      await awaitProjectEvent(project.projectId, retry.seq, 'repository_import_failed');
      expect((await client.getProject(project.projectId)).repositoryImport).toMatchObject({
        private: true, errorCode: 'credential_missing', message: expect.stringContaining('da ricollegare'),
      });
    } finally {
      writeFileSync(environment.masterKeyFile, masterKey);
    }
  }, 90_000);

  it('requires a replacement when the Git server rejects a private token', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-rejected@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Rejected private token',
      goal: { expectedKnowledge: 'Understand the code.', expectedCapabilities: 'Read a file.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const token = 'incorrect-private-token-9384';
    expectedAuthorization = 'Basic rejected';
    try {
      await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token });
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private.git'),
        reference: 'refs/heads/main', private: true,
      });
      const stream = await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
      const snapshot = await client.getProject(project.projectId);
      expect(snapshot.repositorySource).toBeNull();
      expect(snapshot.repositoryImport).toMatchObject({
        errorCode: 'token_rejected',
        message: `Token non accettato da ${new URL(repositoryUrl).host}: aggiornalo.`,
        credential: { kind: 'git_token', lastFour: '9384' },
      });
      expect(JSON.stringify(snapshot) + stream).not.toContain(token);

      // A 403 from the Git server is treated like a 401: the token has to be replaced, no generic retry.
      const forbidden = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/forbidden.git'),
        reference: 'refs/heads/main', private: true,
      });
      const forbiddenStream = await awaitProjectEvent(project.projectId, forbidden.seq, 'repository_import_failed');
      const afterForbidden = await client.getProject(project.projectId);
      expect(afterForbidden.repositorySource).toBeNull();
      expect(afterForbidden.repositoryImport).toMatchObject({
        errorCode: 'token_rejected',
        message: `Token non accettato da ${new URL(repositoryUrl).host}: aggiornalo.`,
        credential: { kind: 'git_token', lastFour: '9384' },
      });
      expect(JSON.stringify(afterForbidden) + forbiddenStream).not.toContain(token);
    } finally {
      expectedAuthorization = null;
    }
  }, 90_000);

  it('disconnects during a private download without publishing a late result', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-disconnect@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Disconnect private repository',
      goal: { expectedKnowledge: 'Understand the code.', expectedCapabilities: 'Read a file.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const token = 'private-token-for-disconnect-4815';
    expectedAuthorization = `Basic ${Buffer.from(`git:${token}`).toString('base64')}`;
    const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>(), closed: Promise.withResolvers<void>() };
    heldImport = gate;
    try {
      await client.saveGitCredential({ sourceId: project.projectId, origin: new URL(repositoryUrl).origin, token });
      const receipt = await client.importRepository(project.projectId, {
        commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/private-held.git'),
        reference: 'refs/heads/main', private: true,
      });
      await gate.entered.promise;
      await client.disconnectGitCredential(project.projectId);
      await client.disconnectGitCredential(project.projectId);
      await gate.closed.promise;
      gate.release.resolve();
      await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_cancelled');
      expect((await client.getProject(project.projectId)).repositorySource).toBeNull();
      expect((await client.getGitCredentials()).some((credential) => credential.sourceId === project.projectId)).toBe(false);
    } finally {
      heldImport = null;
      expectedAuthorization = null;
      gate.release.resolve();
    }
  }, 90_000);

  it('removes the Git tokens of an erased project and keeps those of other projects', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-erased-token@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const createProject = async (topic: string) => {
      const project = await client.createProject({
        commandId: newCommandId(), topic,
        goal: { expectedKnowledge: 'Understand the code.', expectedCapabilities: 'Read a file.' },
      });
      await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
      return project.projectId;
    };
    const erased = await createProject('Erased private repository');
    const kept = await createProject('Kept private repository');
    const origin = new URL(repositoryUrl).origin;
    await client.saveGitCredential({ sourceId: erased, origin, token: 'erased-project-token-1357' });
    await client.saveGitCredential({ sourceId: kept, origin, token: 'kept-project-token-2468' });
    expect(await environment.runCli(['erase', '--project', erased])).toBe('Project erased.');
    const remaining = await client.getGitCredentials();
    expect(remaining.some((credential) => credential.sourceId === erased)).toBe(false);
    expect(remaining.find((credential) => credential.sourceId === kept)).toMatchObject({ kind: 'git_token', lastFour: '2468' });
    await expect(client.disconnectGitCredential(erased)).resolves.toMatchObject({ message: expect.stringMatching(/Revocalo.*Git/) });
    expect((await client.getGitCredentials()).some((credential) => credential.sourceId === kept)).toBe(true);
    await client.disconnectGitCredential(kept);
  }, 90_000);

  it('does not link a Git credential to a source that the learner does not own', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-credential-owner@example.test',
        password: 'a-long-test-password', birthYear: 1990,
      });
    }
    const response = await authenticatedFetch(`${environment.baseUrl}/api/account/git-credentials`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sourceId: '11111111-1111-4111-8111-111111111111',
        origin: new URL(repositoryUrl).origin,
        token: 'personal-token-not-for-another-source',
      }),
    });
    expect(response.status).toBe(404);
  }, 90_000);

  it('blocks a repository resolving to a forbidden address at the worker boundary', async () => {
    const client = clientAtCurrentAddress();
    if (!cookie) {
      const account = await client.bootstrap({
        code: await createBootstrapCode(environment), email: 'repository-egress@example.test',
        password: 'a-long-egress-password', birthYear: 1990,
      });
      if ('message' in account) throw new Error(account.message);
    }
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Blocked repository address',
      goal: { expectedKnowledge: 'Understand egress.', expectedCapabilities: 'Reject private addresses.' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: 'https://169.254.169.254/repository.git', reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositorySource: null, repositoryImport: { status: 'failed', errorCode: 'address_blocked' },
    });
  }, 90_000);

});

it('stops a silent Git server using the configured silence limit', async () => {
  const originalEnvironment = environment;
  const originalCookie = cookie;
  const previousLimits = process.env.MENTAT_LIMITS_FILE;
  const limitsFile = join(fixtureDirectory, 'limits.json');
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  writeFileSync(limitsFile, JSON.stringify({ ...limits, repositorySilenceMs: 500 }));
  process.env.MENTAT_LIMITS_FILE = limitsFile;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true });
    environment = isolated;
    cookie = '';
    const client = clientAtCurrentAddress();
    const code = await createBootstrapCode(isolated);
    await client.bootstrap({ code, email: 'silent@example.test', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Silent Git',
      goal: { expectedKnowledge: 'Repository structure', expectedCapabilities: 'Read a file' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/silent.git'), reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositorySource: null,
      repositoryImport: { status: 'failed', message: expect.stringContaining('non risponde') },
    });
    expect(JSON.parse(await isolated.runCli(['measurements', 'jobs']))).toMatchObject({
      repositoryImports: { contentLimit: 0, transferLimit: 0, silence: 1 },
    });
    const activeProject = await client.createProject({
      commandId: newCommandId(), topic: 'Slow active Git',
      goal: { expectedKnowledge: 'Repository structure', expectedCapabilities: 'Read a file' },
    });
    await awaitProjectEvent(activeProject.projectId, activeProject.seq - 1, 'project_created');
    const activeImport = await client.importRepository(activeProject.projectId, {
      commandId: newCommandId(), url: repositoryUrl.replace('/repository.git', '/slow.git'), reference: 'refs/heads/main',
    });
    await awaitProjectEvent(activeProject.projectId, activeImport.seq, 'repository_import_succeeded');
    await expect(client.readRepositoryFile(activeProject.projectId, 'README.md')).resolves.toMatchObject({ path: 'README.md' });
  } finally {
    await isolated?.close();
    environment = originalEnvironment;
    cookie = originalCookie;
    if (previousLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previousLimits;
  }
}, 90_000);

it.each([
  { name: 'text', limit: { repositoryMaxTextBytes: 20 } },
  { name: 'file count', limit: { repositoryMaxFiles: 1 } },
])('reports the largest folders when the configured $name limit is exceeded, then permits a clean retry', async ({ name, limit }) => {
  const originalEnvironment = environment;
  const originalCookie = cookie;
  const previousLimits = process.env.MENTAT_LIMITS_FILE;
  const limitsFile = join(fixtureDirectory, 'small-limits.json');
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  writeFileSync(limitsFile, JSON.stringify({ ...limits, ...limit }));
  process.env.MENTAT_LIMITS_FILE = limitsFile;
  let isolated: TestEnvironment | undefined;
  try {
    const source = join(fixtureDirectory, 'source');
    mkdirSync(join(source, 'largest'), { recursive: true });
    writeFileSync(join(source, 'largest', `${name}.txt`), 'A sizeable text file\n');
    git(['add', '.'], source);
    git(['commit', '-m', 'Add a folder'], source);
    git(['push', 'origin', 'refs/heads/main'], source);
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true });
    environment = isolated;
    cookie = '';
    const client = clientAtCurrentAddress();
    const code = await createBootstrapCode(isolated);
    await client.bootstrap({ code, email: 'limits@example.test', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Repository limit',
      goal: { expectedKnowledge: 'Repository structure', expectedCapabilities: 'Read a file' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositorySource: null,
      repositoryImport: { status: 'failed', message: expect.stringContaining('largest') },
    });
    const measurements = await isolated.runCli(['measurements', 'jobs']);
    expect(JSON.parse(measurements)).toMatchObject({ repositoryImports: { contentLimit: 1, transferLimit: 0, silence: 0 } });
    expect(measurements).not.toContain('largest');
    expect(measurements).not.toContain(project.projectId);
    const retry = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'refs/tags/main',
    });
    await awaitProjectEvent(project.projectId, retry.seq, 'repository_import_succeeded');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositoryImport: { status: 'completed' },
      repositorySource: { snapshot: { commit: repositoryCommit } },
    });
  } finally {
    await isolated?.close();
    environment = originalEnvironment;
    cookie = originalCookie;
    if (previousLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previousLimits;
  }
}, 90_000);

it('refuses an intranet host when no internal Git host is configured', async () => {
  const originalEnvironment = environment;
  const originalCookie = cookie;
  const previousHosts = process.env.MENTAT_GIT_INTERNAL_HOSTS;
  delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true });
    environment = isolated;
    cookie = '';
    const client = clientAtCurrentAddress();
    await client.bootstrap({ code: await createBootstrapCode(isolated), email: 'no-intranet@example.test', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Default intranet list',
      goal: { expectedKnowledge: 'Repository structure', expectedCapabilities: 'Read a file' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const requestsBefore = fixtureRequests;
    // The same reachable fixture that the configured environment imports from.
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect((await client.getProject(project.projectId)).repositoryImport).toMatchObject({ status: 'failed' });
    expect((await client.getProject(project.projectId)).repositorySource).toBeNull();
    expect(fixtureRequests).toBe(requestsBefore);
  } finally {
    await isolated?.close();
    environment = originalEnvironment;
    cookie = originalCookie;
    if (previousHosts === undefined) delete process.env.MENTAT_GIT_INTERNAL_HOSTS;
    else process.env.MENTAT_GIT_INTERNAL_HOSTS = previousHosts;
  }
}, 90_000);

it('reports a configured transfer limit without suggesting exclusions', async () => {
  const originalEnvironment = environment;
  const originalCookie = cookie;
  const previousLimits = process.env.MENTAT_LIMITS_FILE;
  const limitsFile = join(fixtureDirectory, 'transfer-limits.json');
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  writeFileSync(limitsFile, JSON.stringify({ ...limits, repositoryMaxTransferBytes: 1 }));
  process.env.MENTAT_LIMITS_FILE = limitsFile;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true });
    environment = isolated;
    cookie = '';
    const client = clientAtCurrentAddress();
    const code = await createBootstrapCode(isolated);
    await client.bootstrap({ code, email: 'transfer@example.test', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({
      commandId: newCommandId(), topic: 'Transfer limit',
      goal: { expectedKnowledge: 'Repository structure', expectedCapabilities: 'Read a file' },
    });
    await awaitProjectEvent(project.projectId, project.seq - 1, 'project_created');
    const receipt = await client.importRepository(project.projectId, {
      commandId: newCommandId(), url: repositoryUrl, reference: 'refs/heads/main',
    });
    await awaitProjectEvent(project.projectId, receipt.seq, 'repository_import_failed');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositorySource: null,
      repositoryImport: { status: 'failed', message: 'Il repository è troppo grande da scaricare (oltre 1 byte). Le esclusioni non riducono il trasferimento.' },
    });
    expect(JSON.parse(await isolated.runCli(['measurements', 'jobs']))).toMatchObject({
      repositoryImports: { contentLimit: 0, transferLimit: 1, silence: 0 },
    });
  } finally {
    await isolated?.close();
    environment = originalEnvironment;
    cookie = originalCookie;
    if (previousLimits === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previousLimits;
  }
}, 90_000);

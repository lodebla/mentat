// The release step «Mentat spiega Mentat» (`mentat verify-release`) against a real stack, with a provider controlled by the test
// standing in for the model and a local Git repository standing in for the forge. A real model cannot run here: these tests
// prove the path and the shape of the outcome, which is why a controlled run never counts as a verified release.
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { releasePerformanceStatement } from '../apps/cli/src/release-verification';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Mode = 'valid' | 'unreferenced' | 'invalid';
/** The parts of the result file the assertions read directly. */
interface Outcome { failure: Record<string, string> | null; model: { modelConfigId: string } | null }
let mode: Mode = 'valid';
let environment: TestEnvironment;
let root = '';
let buildFile = '';
let releaseCommit = '';
let endpoint = '';
const missingCommit = 'b'.repeat(40);
const testerPassword = 'a-long-release-password';
const previous = { root: process.env.MENTAT_REPOSITORY_ROOT, build: process.env.MENTAT_BUILD_INFO_FILE };

const roadmap = (performanceId: string, withReferences: boolean) => ({
  version: '1',
  concepts: [
    { id: 'import', title: 'Importare il repository', estimatedMinutes: 30, prerequisiteIds: [], ...(withReferences ? { codeRefs: [{ path: 'src/import.ts', startLine: 1, endLine: 3 }, { path: 'src' }] } : {}) },
  ],
  targets: [1, 2, 3].map((n) => ({ id: `import-${n}`, conceptId: 'import', revision: '1', statement: `Spiegare l'importazione ${n}`, requiredLevel: 2 })),
  performances: [{ id: performanceId, description: releasePerformanceStatement, conceptIds: ['import'] }],
});
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const performanceId = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\W{1,8}statement/.exec(body)?.[1] ?? newCommandId();
    const args = mode === 'invalid' ? { version: '1', concepts: [], targets: [], performances: [] } : roadmap(performanceId, mode === 'valid');
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'release-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"release-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

function setBuild(commit: string): void {
  writeFileSync(buildFile, JSON.stringify({ repositoryUrl: 'local:mentat', commit, version: '1.2.3' }));
}

async function verify(args: { commit?: string; model?: 'real' | 'controlled'; email?: string; password?: string; baseUrl?: string } = {}): Promise<{ result: Outcome; failed: boolean }> {
  const output = join(root, `result-${newCommandId()}.json`);
  const command = ['verify-release', '--base-url', args.baseUrl ?? environment.baseUrl!, '--email', args.email ?? 'qa@example.test', '--commit', args.commit ?? releaseCommit,
    '--model', args.model ?? 'controlled', '--password-stdin', '--output', output, '--generation-timeout-seconds', '120', '--import-timeout-seconds', '60'];
  let failed = false;
  try {
    await environment.runCli(command, args.password ?? testerPassword);
  } catch { failed = true; }
  const result: Outcome = JSON.parse(readFileSync(output, 'utf8')); // The file is written by the command under test.
  return { result, failed };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-g10-release-'));
  const source = join(root, 'tester', 'mentat');
  mkdirSync(join(source, 'src'), { recursive: true });
  writeFileSync(join(source, 'src', 'import.ts'), 'export function importRepository() {\n  return 42;\n}\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main'); git('config', 'user.email', 'release@example.test'); git('config', 'user.name', 'Release'); git('add', '.'); git('commit', '-m', 'release');
  releaseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
  buildFile = join(root, 'build-info.json');
  setBuild(releaseCommit);
  process.env.MENTAT_REPOSITORY_ROOT = root;
  process.env.MENTAT_BUILD_INFO_FILE = buildFile;
  provider.listen(0, '127.0.0.1'); await once(provider, 'listening');
  const address = provider.address();
  if (!address || typeof address === 'string') throw new Error('Missing provider');
  endpoint = `http://127.0.0.1:${address.port}/v1`;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
  const admin = new MentatClient({ baseUrl: environment.baseUrl! });
  await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'admin-g10@example.test', username: 'learner', password: 'a-long-admin-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${endpoint}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await environment.runCli(['models', 'configure', '--request-json', JSON.stringify({
    role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'release-model',
    endpointCredentialId: credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {},
  })]);
  await environment.runCli(['create-test-account', '--email', 'qa@example.test', '--password', testerPassword, '--birth-year', '1995']);
  // The local forge is addressed per learner folder, so the preparation gives the test account the folder name.
  const database = createDatabase(environment.databaseUrl, 1);
  try { await database.pool.query("UPDATE accounts SET username = 'tester' WHERE email = 'qa@example.test'"); } finally { await database.pool.end(); }
}, 180_000);

afterAll(async () => {
  await environment?.close();
  if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  for (const [key, value] of [['MENTAT_REPOSITORY_ROOT', previous.root], ['MENTAT_BUILD_INFO_FILE', previous.build]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) rmSync(root, { recursive: true, force: true });
}, 60_000);

describe('G10: release verification «Mentat spiega Mentat»', () => {
  it('runs the public path on the release commit and reports a valid roadmap without secrets, marking a controlled provider as not verifying the release', async () => {
    const { result, failed } = await verify();
    expect(failed).toBe(false);
    expect(result).toMatchObject({
      schemaVersion: 1,
      release: { commit: releaseCommit, version: '1.2.3' },
      modelClass: 'controlled',
      model: { role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'release-model', verificationStatus: 'experimental', reasoningEffort: null },
      outcome: 'valid_roadmap',
      releaseVerified: false,
      failure: null,
      roadmap: { concepts: 1, targets: 3, codeReferences: 2, warnings: 0 },
    });
    expect(result.model).toMatchObject({ modelConfigId: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const text = JSON.stringify(result);
    for (const secret of [endpoint, testerPassword, 'endpointCredentialId', 'apiKeyCredentialId']) expect(text).not.toContain(secret);

    // The ordinary API of the test account shows the project and its roadmap, not the evidence of the verification.
    const tester = await signedIn();
    const [summary] = await tester.listProjects();
    const project = await tester.getProject(summary!.projectId);
    expect(project).toMatchObject({ topic: 'Impara Mentat', learnMentat: { follow: 'installed_version' }, roadmap: { status: 'approved' } });
    const published = JSON.stringify(project);
    for (const evidence of ['releaseVerified', 'modelClass', 'release-model', result.model?.modelConfigId ?? '']) expect(published).not.toContain(evidence);
  }, 240_000);

  it('counts a valid roadmap of a real model as the release verification only when the operator declares the model real', async () => {
    const { result, failed } = await verify({ model: 'real' });
    expect(failed).toBe(false);
    expect(result).toMatchObject({ modelClass: 'real', outcome: 'valid_roadmap', releaseVerified: true });
  }, 240_000);

  it('reports an explicit negative outcome for a roadmap without code references or an invalid roadmap, with only stage and code', async () => {
    mode = 'unreferenced';
    const unreferenced = await verify();
    expect(unreferenced.failed).toBe(true);
    expect(unreferenced.result).toMatchObject({ outcome: 'failed', releaseVerified: false, failure: { stage: 'references', code: 'no_references' }, roadmap: null });

    mode = 'invalid';
    const invalid = await verify();
    expect(invalid.failed).toBe(true);
    expect(invalid.result).toMatchObject({ outcome: 'failed', releaseVerified: false, failure: { stage: 'generation', code: 'roadmap_failed' } });
    expect(Object.keys(invalid.result.failure ?? {}).sort()).toEqual(['code', 'stage']);
    mode = 'valid';
  }, 300_000);

  it('does not reuse a successful verification of an earlier commit when the new commit cannot be imported or the build differs', async () => {
    const earlier = await verify();
    expect(earlier.result).toMatchObject({ outcome: 'valid_roadmap', release: { commit: releaseCommit } });

    setBuild(missingCommit);
    await environment.restart();
    const unavailable = await verify({ commit: missingCommit });
    expect(unavailable.failed).toBe(true);
    expect(unavailable.result).toMatchObject({ outcome: 'failed', releaseVerified: false, release: { commit: missingCommit }, failure: { stage: 'import' }, roadmap: null });

    const mismatch = await verify({ commit: releaseCommit });
    expect(mismatch.failed).toBe(true);
    expect(mismatch.result).toMatchObject({ outcome: 'failed', failure: { stage: 'build', code: 'commit_mismatch' } });

    setBuild(releaseCommit);
    await environment.restart();
  }, 300_000);

  it('refuses accounts that are not authorized test accounts and wrong credentials', async () => {
    const notTest = await verify({ email: 'admin-g10@example.test', password: 'a-long-admin-password' });
    expect(notTest.failed).toBe(true);
    expect(notTest.result).toMatchObject({ outcome: 'failed', failure: { stage: 'account', code: 'not_test_account' } });
    const wrong = await verify({ password: 'a-wrong-release-password' });
    expect(wrong.failed).toBe(true);
    expect(wrong.result).toMatchObject({ outcome: 'failed', failure: { stage: 'account' } });
    const unreachable = await verify({ baseUrl: 'http://127.0.0.1:1' });
    expect(unreachable.result).toMatchObject({ outcome: 'failed', failure: { stage: 'account', code: 'request_failed' } });
  }, 120_000);

  it('replaces an earlier result file with an interrupted marker before running', async () => {
    const output = join(root, 'interrupted.json');
    writeFileSync(output, JSON.stringify({ outcome: 'valid_roadmap', release: { commit: missingCommit } }));
    await environment.runCli(['verify-release', '--base-url', 'http://127.0.0.1:1', '--email', 'qa@example.test', '--commit', releaseCommit, '--model', 'controlled', '--password-stdin', '--output', output], testerPassword).catch(() => undefined);
    expect(existsSync(output)).toBe(true);
    expect(JSON.parse(readFileSync(output, 'utf8'))).toMatchObject({ outcome: 'failed', release: { commit: releaseCommit } });
  }, 60_000);
  it('replaces an earlier success with the interrupted marker before it waits for the password', async () => {
    const output = join(root, 'waiting.json');
    writeFileSync(output, JSON.stringify({ outcome: 'valid_roadmap', release: { commit: missingCommit } }));
    // The password never arrives: standard input stays open, as when the process is killed while the operator is still typing.
    const child = spawn(process.execPath, [resolve(process.cwd(), 'node_modules/tsx/dist/cli.mjs'), resolve(process.cwd(), 'apps/cli/src/index.ts'),
      'verify-release', '--base-url', environment.baseUrl!, '--email', 'qa@example.test', '--commit', releaseCommit, '--model', 'controlled', '--password-stdin', '--output', output],
    { stdio: ['pipe', 'ignore', 'ignore'] });
    try {
      await expect.poll(() => JSON.parse(readFileSync(output, 'utf8')), { timeout: 30_000 })
        .toMatchObject({ outcome: 'failed', releaseVerified: false, failure: { stage: 'run', code: 'interrupted' }, release: { commit: releaseCommit } });
    } finally {
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
    }
  }, 60_000);

  it('names the model that generated the roadmap, not the one that was active when the verification started', async () => {
    // A relay holds the creation of the project, so the generator can be changed after the command has read its configuration.
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const relay = createServer((request, response) => {
      void (async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        if (request.method === 'POST' && request.url === '/api/learn-mentat/projects') { held.resolve(); await release.promise; }
        const headers: IncomingHttpHeaders = { ...request.headers };
        delete headers.host; delete headers['content-length']; delete headers.connection;
        const upstream = await fetch(new URL(request.url!, environment.baseUrl!), {
          method: request.method, headers: headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined,
        });
        const answered: Record<string, string | string[]> = { 'content-type': upstream.headers.get('content-type') ?? 'application/json' };
        const cookies = upstream.headers.getSetCookie();
        if (cookies.length) answered['set-cookie'] = cookies;
        response.writeHead(upstream.status, answered);
        response.end(Buffer.from(await upstream.arrayBuffer()));
      })();
    });
    relay.listen(0, '127.0.0.1'); await once(relay, 'listening');
    const address = relay.address();
    if (!address || typeof address === 'string') throw new Error('Missing relay');
    const configure = async (model: string): Promise<void> => {
      const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
      await environment.runCli(['models', 'configure', '--request-json', JSON.stringify({
        role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model,
        endpointCredentialId: credentials.find((entry) => entry.kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {},
      })]);
    };
    try {
      const running = verify({ model: 'real', baseUrl: `http://127.0.0.1:${address.port}` });
      await held.promise;
      await configure('release-model-b');
      release.resolve();
      const { result, failed } = await running;
      expect(failed).toBe(false);
      expect(result).toMatchObject({ outcome: 'valid_roadmap', model: { role: 'roadmap_generator', model: 'release-model-b' } });
    } finally {
      release.resolve();
      relay.closeAllConnections();
      relay.close();
      await configure('release-model');
    }
  }, 300_000);
});

async function signedIn(): Promise<MentatClient> {
  let cookie = '';
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  } });
  await client.login({ identifier: 'qa@example.test', password: testerPassword });
  return client;
}

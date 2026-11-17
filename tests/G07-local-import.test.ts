import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let root: string;
const previousGlobalGitConfig = process.env.GIT_CONFIG_GLOBAL;
const previousSystemGitConfig = process.env.GIT_CONFIG_SYSTEM;
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
let cookie = '';
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mentat-local-repos-'));
  const source = join(root, 'learner', 'repo');
  mkdirSync(source, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'learner@example.test');
  git('config', 'user.name', 'Learner');
  writeFileSync(join(source, 'README.md'), 'committed\n');
  mkdirSync(join(source, 'node_modules'), { recursive: true });
  writeFileSync(join(source, 'node_modules', 'excluded.js'), 'excluded\n');
  git('add', '.');
  git('commit', '-m', 'fixture');
  execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: source, input: randomBytes(100_000), stdio: ['pipe', 'ignore', 'ignore'] });
  writeFileSync(join(source, 'README.md'), 'uncommitted\n');
  writeFileSync(join(source, 'untracked.txt'), 'untracked\n');
  mkdirSync(join(root, 'other'), { recursive: true });
  mkdirSync(join(root, 'learner', 'not-git'));
  symlinkSync(join(root, 'other'), join(root, 'learner', 'escape'));
  symlinkSync(join(root, 'learner', 'repo'), join(root, 'learner', 'alias'));
  git('clone', '--bare', source, join(root, 'learner', 'bare.git'));
  git('--git-dir', join(root, 'learner', 'bare.git'), 'gc');
  git('clone', source, join(root, 'learner', 'detached'));
  git('-C', join(root, 'learner', 'detached'), 'checkout', '--detach');
  git('--git-dir', join(root, 'learner', 'bare.git'), 'config', 'uploadpack.packObjectsHook', `touch ${join(root, 'executed')}`);
  writeFileSync(join(root, 'hostile-git-config'), `[uploadpack]\n\tpackObjectsHook = touch ${join(root, 'host-config-executed')}\n`);
  process.env.GIT_CONFIG_GLOBAL = join(root, 'hostile-git-config');
  process.env.GIT_CONFIG_SYSTEM = join(root, 'hostile-git-config');
  process.env.MENTAT_REPOSITORY_ROOT = root;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
}, 90_000);

afterAll(async () => {
  await environment?.close();
  if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
  else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
  if (previousGlobalGitConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGlobalGitConfig;
  if (previousSystemGitConfig === undefined) delete process.env.GIT_CONFIG_SYSTEM;
  else process.env.GIT_CONFIG_SYSTEM = previousSystemGitConfig;
  if (root) rmSync(root, { recursive: true, force: true });
}, 30_000);

it('imports only the committed branch from the learner local repository', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'local@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Local Git', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Read files' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await expect(client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo', private: true })).rejects.toMatchObject({ status: 400 });
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
  expect((await client.getProject(project.projectId)).repositorySource?.ref).toBe('refs/heads/main');
  expect((await client.getProject(project.projectId)).repositorySource).toMatchObject({ isPrivate: true });
  expect((await client.getProject(project.projectId)).repositorySource).not.toHaveProperty('credential');
  expect((await client.getProject(project.projectId)).repositorySource?.snapshot.importReport.excluded).toContainEqual({ path: 'node_modules', reason: 'excluded-directory' });
  await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ content: 'committed\n' });
  await expect(client.readRepositoryFile(project.projectId, 'untracked.txt')).rejects.toMatchObject({ status: 404 });
}, 90_000);

it('lists only the authenticated learner directories without following symlinks', async () => {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/repositories/local`);
  expect(response.status).toBe(200);
  const result: unknown = await response.json();
  expect(result).toEqual(expect.objectContaining({ repositories: expect.arrayContaining(['bare.git', 'repo', 'detached']) }));
  expect(JSON.stringify(result)).not.toContain('escape');
  expect(JSON.stringify(result)).not.toContain('other');
}, 30_000);

it('rejects traversal and symlink escapes and reports non-Git directories', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Local safety', goal: { expectedKnowledge: 'Boundaries', expectedCapabilities: 'Keep files private' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await expect(client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:../other' })).rejects.toMatchObject({ status: 400 });
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:escape' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
  expect((await client.getProject(project.projectId)).repositoryImport?.message).toMatch(/non consentito/);
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:not-git' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.message, { timeout: 30_000 }).toBe('Non è un repository Git');
}, 90_000);

it('imports a bare repository and a detached HEAD without using repository configuration', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  for (const [path, ref] of [['bare.git', 'refs/heads/main'], ['detached', /^[0-9a-f]{40}$/], ['alias', 'refs/heads/main']] as const) {
    const project = await client.createProject({ commandId: newCommandId(), topic: `Local ${path}`, goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Read files' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: `local:${path}` });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    expect((await client.getProject(project.projectId)).repositorySource?.ref).toEqual(ref instanceof RegExp ? expect.stringMatching(ref) : ref);
  }
  expect(existsSync(join(root, 'executed'))).toBe(false);
  expect(existsSync(join(root, 'host-config-executed'))).toBe(false);
}, 90_000);

it('does not enumerate or import another learner’s folders', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const ownerCookie = cookie;
  await client.createAccount({ email: 'other@example.test', username: 'other', password: 'another-long-password', birthYear: 1990 });
  cookie = '';
  await client.login({ identifier: 'other', password: 'another-long-password' });
  const listing = await client.listLocalRepositories();
  expect(listing.repositories).toEqual([]);
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Other learner', goal: { expectedKnowledge: 'Git', expectedCapabilities: 'Keep data private' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
  await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
  expect((await client.getProject(project.projectId)).repositorySource).toBeNull();
  cookie = ownerCookie;
}, 90_000);

it('enforces the configured transfer limit without publishing a partial copy', async () => {
  const previous = process.env.MENTAT_LIMITS_FILE;
  const oldCookie = cookie;
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  const path = join(root, 'limits.json');
  writeFileSync(path, JSON.stringify({ ...limits, repositoryMaxTransferBytes: 1 }));
  process.env.MENTAT_LIMITS_FILE = path;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    cookie = '';
    const client = new MentatClient({ baseUrl: isolated.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(isolated), email: 'limit@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Transfer limit', goal: { expectedKnowledge: 'Limits', expectedCapabilities: 'Avoid partial imports' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
    expect(await client.getProject(project.projectId)).toMatchObject({ repositorySource: null, repositoryImport: { errorCode: 'repository_transfer_limit' } });
    expect((await client.getProject(project.projectId)).repositoryImport?.message).toBe('Il repository è troppo grande da scaricare (oltre 1 byte). Le esclusioni non riducono il trasferimento.');
  } finally {
    await isolated?.close();
    cookie = oldCookie;
    if (previous === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previous;
  }
}, 90_000);

it('does not transfer unreachable objects when enforcing the transfer limit', async () => {
  const previous = process.env.MENTAT_LIMITS_FILE;
  const oldCookie = cookie;
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  const path = join(root, 'selective-limits.json');
  writeFileSync(path, JSON.stringify({ ...limits, repositoryMaxTransferBytes: 30_000 }));
  process.env.MENTAT_LIMITS_FILE = path;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    cookie = '';
    const client = new MentatClient({ baseUrl: isolated.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(isolated), email: 'selective@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Selective transfer', goal: { expectedKnowledge: 'Git history', expectedCapabilities: 'Import one commit' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    await expect(client.readRepositoryFile(project.projectId, 'README.md')).resolves.toMatchObject({ content: 'committed\n' });
  } finally {
    await isolated?.close();
    cookie = oldCookie;
    if (previous === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previous;
  }
}, 90_000);

it('applies the configured content limit to a local folder like a remote one', async () => {
  const previous = process.env.MENTAT_LIMITS_FILE;
  const oldCookie = cookie;
  const limits = JSON.parse(readFileSync('config/limits.json', 'utf8')) as Record<string, number>;
  const path = join(root, 'content-limits.json');
  // The committed README.md has 10 bytes; 5 is below it.
  writeFileSync(path, JSON.stringify({ ...limits, repositoryMaxTextBytes: 5 }));
  process.env.MENTAT_LIMITS_FILE = path;
  let isolated: TestEnvironment | undefined;
  try {
    isolated = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    cookie = '';
    const client = new MentatClient({ baseUrl: isolated.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(isolated), email: 'content@example.test', username: 'learner', password: 'a-long-test-password', birthYear: 1990 });
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Local content limit', goal: { expectedKnowledge: 'Limits', expectedCapabilities: 'Avoid partial imports' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('failed');
    expect(await client.getProject(project.projectId)).toMatchObject({
      repositorySource: null,
      repositoryImport: { errorCode: 'repository_content_limit', message: expect.stringContaining('limite di contenuto') },
    });
  } finally {
    await isolated?.close();
    cookie = oldCookie;
    if (previous === undefined) delete process.env.MENTAT_LIMITS_FILE;
    else process.env.MENTAT_LIMITS_FILE = previous;
  }
}, 90_000);

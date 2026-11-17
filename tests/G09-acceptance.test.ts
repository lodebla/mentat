// Acceptance test written by the orchestrator BEFORE the implementation of G09.
// Public API only (commands, project snapshot, event stream); the controlled provider is the model boundary.
// The implementer may change it, but every change is compared against the saved original and must be justified.
//
// Assumptions made without seeing the implementation (adapt names, keep the behaviour):
// tool arguments are `{ path }` for `list_files`/`read_file` and `{ query }` for `search_code` (spec §12 names
// `ListFilesArgs`, `ReadFileArgs`, `SearchCodeArgs`), and a session can be activated on `node-a` as in the T02 tests.
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = {
  name: 'ask',
  args: { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Dove viene applicato il ritardo?' }, response: { kind: 'free_text' } },
};
// Markers that exist only inside the fixture repository.
const SOURCE_MARKER = 'applyReplicaLag_7f3a';
const EXCLUDED_MARKER = 'vendoredSecret_91c2';

let environment: TestEnvironment;
let client: MentatClient;
let root = '';
let cookie = '';
const previousRepositoryRoot = process.env.MENTAT_REPOSITORY_ROOT;
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    const calls = (scripts.shift() ?? [ask]).map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta, finish_reason: finish }], ...(finish ? { usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } } : {}) })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: calls }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

async function waitForEvent(projectId: string, after: number, name: string): Promise<string> {
  const controller = new AbortController();
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]) });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
    return transcript;
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

describe('G09 acceptance: the tutor reads the project copy of the repository', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g09-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    mkdirSync(join(source, 'node_modules', 'dep'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), '# Replica demo\n');
    writeFileSync(join(source, 'src', 'replica.ts'), `export function ${SOURCE_MARKER}(ms: number): number {\n  return ms * 2;\n}\n`);
    writeFileSync(join(source, 'node_modules', 'dep', 'index.js'), `module.exports = '${EXCLUDED_MARKER}';\n`);
    git('add', '-f', '.');
    git('commit', '-m', 'fixture');
    process.env.MENTAT_REPOSITORY_ROOT = root;

    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, allowUsernames: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g09@example.test', username: 'learner', password: 'a-long-g09-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
    if (previousRepositoryRoot === undefined) delete process.env.MENTAT_REPOSITORY_ROOT;
    else process.env.MENTAT_REPOSITORY_ROOT = previousRepositoryRoot;
    if (root) rmSync(root, { recursive: true, force: true });
  }, 60_000);

  it('lists, reads and searches the imported copy in one turn, keeps excluded entries unreadable and ends with one action', async () => {
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Replica demo', goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read the code' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });

    const firstRequest = requests.length;
    scripts.push(
      [{ name: 'list_files', args: { path: '' } }],
      [{ name: 'read_file', args: { path: 'src/replica.ts' } }],
      [{ name: 'search_code', args: { query: SOURCE_MARKER } }],
      [{ name: 'read_file', args: { path: 'node_modules/dep/index.js' } }],
      [ask],
    );
    const receipt = await client.sendTutorMessage(project.projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Dove si applica il ritardo?' });
    const stream = await waitForEvent(project.projectId, receipt.seq, 'conversation_updated');

    // Four reads did not close the turn and did not consume corrections: exactly five model invocations, one confirmed action.
    const invocations = requests.slice(firstRequest);
    expect(invocations).toHaveLength(5);
    const entries = (await client.getProject(project.projectId)).conversation?.entries ?? [];
    expect(entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined).map((entry) => [entry.action, entry.text])).toEqual([['ask', 'Dove viene applicato il ritardo?']]);

    // What the model received back, observed at the provider boundary.
    // list_files: the source file is listed; the excluded directory is listed as excluded, with a reason.
    expect(invocations[1]).toContain('README.md');
    expect(invocations[1]).toMatch(/node_modules[^\n]*escluso/);
    // read_file: the real content of the project copy.
    expect(invocations[2]).toContain(SOURCE_MARKER);
    // search_code: finds the file that contains the text.
    expect(invocations[3]).toContain('src/replica.ts');
    // read_file on an excluded entry: an error with the reason, never the content.
    expect(invocations[4]).toMatch(/escluso/);
    expect(invocations.join('\n')).not.toContain(EXCLUDED_MARKER);

    // Every read was shown to the learner while the turn was running.
    expect(stream).toContain('src/replica.ts');

    // Another account can neither see the project nor make the tutor read it.
    const admin = cookie;
    const created = await authenticatedFetch(`${environment.baseUrl}/api/admin/accounts`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'other-g09@example.test', username: 'other', password: 'another-g09-password', birthYear: 1990, isTest: true }) });
    expect(created.status).toBe(201);
    cookie = '';
    const login = await authenticatedFetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: 'other-g09@example.test', password: 'another-g09-password' }) });
    expect(login.status).toBe(200);
    const before = requests.length;
    await expect(client.sendTutorMessage(project.projectId, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: 1, text: 'Leggi il codice' })).rejects.toMatchObject({ status: 404 });
    expect(requests.length).toBe(before);
    cookie = admin;
  }, 150_000);
});

// Acceptance test written by the orchestrator BEFORE the implementation of G13.
// Public API only (commands, project snapshot, event stream); the controlled provider is the model boundary.
// The implementer may change it, but every change is compared against the saved original and must be justified.
//
// Builds on the G12 fixture (project with an imported local repository, controlled Tutor provider).
// Assumptions to adapt (and log): attachments travel with `sendTutorMessage(..., { attachments: [{ name, contentBase64 }] })`,
// the snapshot lists them under `attachments` with `{ attachmentId, name, logicalPath, status }`, and a refused message
// is an SDK error whose message names the file and the reason. The behaviour asserted below must not change.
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
const SECOND_LINE = 'return ms * 2 + 41_93;';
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

describe('G13 acceptance: text attachments are accepted with their message or not at all', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g13-'));
    const source = join(root, 'learner', 'repo');
    mkdirSync(join(source, 'src'), { recursive: true });
    mkdirSync(join(source, 'node_modules', 'dep'), { recursive: true });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: source, stdio: 'ignore' });
    git('init', '-b', 'main');
    git('config', 'user.email', 'learner@example.test');
    git('config', 'user.name', 'Learner');
    writeFileSync(join(source, 'README.md'), '# Replica demo\n');
    writeFileSync(join(source, 'src', 'replica.ts'), `\uFEFFexport function ${SOURCE_MARKER}(ms: number): number {\n  ${SECOND_LINE}\r\n}\n`);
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g13@example.test', username: 'learner', password: 'a-long-g13-password', birthYear: 1990 });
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

  async function studyWithRepository(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Replica lag', expectedCapabilities: 'Read the code' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 30_000 }).toBe('completed');
    const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
  }

  const file = (name: string, text: string | Buffer) => ({ name, contentBase64: Buffer.from(text).toString('base64') });

  it('accepts a message with its text files as immutable sources, once, without colliding with the repository', async () => {
    const { projectId, sessionId } = await studyWithRepository('Attachments accepted');
    const command = {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Ecco i miei appunti',
      // Same name twice, and a name that also exists in the repository copy: none of them collide.
      attachments: [file('note.txt', 'prima nota àè'), file('note.txt', 'seconda nota'), file('replica.ts', '// il mio replica.ts, non quello del repository')],
    };
    await client.sendTutorMessage(projectId, command);
    await client.sendTutorMessage(projectId, command);
    const snapshot = await client.getProject(projectId);
    const attachments = snapshot.attachments ?? [];
    expect(attachments).toHaveLength(3);
    expect(new Set(attachments.map((entry) => entry.attachmentId)).size).toBe(3);
    expect(new Set(attachments.map((entry) => entry.logicalPath)).size).toBe(3);
    expect(attachments.every((entry) => entry.status === 'active')).toBe(true);
    expect(attachments.map((entry) => entry.logicalPath)).not.toContain('src/replica.ts');
    // The message itself was accepted once.
    expect((snapshot.conversation?.entries ?? []).filter((entry) => entry.text === 'Ecco i miei appunti')).toHaveLength(1);
  }, 150_000);

  it('refuses the whole message when one file is not valid UTF-8 text, naming the file and storing nothing', async () => {
    const { projectId, sessionId } = await studyWithRepository('Attachments refused');
    const before = await client.getProject(projectId);
    const refused = client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Messaggio da rifiutare',
      attachments: [file('valido.md', '# ok'), file('binario.txt', Buffer.from([0x61, 0x00, 0x62]))],
    });
    await expect(refused).rejects.toThrow(/binario\.txt/);
    const after = await client.getProject(projectId);
    expect(after.attachments ?? []).toEqual([]);
    expect(JSON.stringify(after.conversation)).not.toContain('Messaggio da rifiutare');
    expect(after.conversation).toEqual(before.conversation);
    // A refused message does not record that the project ever had attachments.
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(JSON.stringify(history)).not.toMatch(/valido\.md|attachment/i);
  }, 150_000);
});

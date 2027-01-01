// Public API only (commands, project snapshot, event stream); the controlled provider is the model boundary.
// Builds on G09 (repository import, tutor reads) and the presentation `codeRefs: [{ path, startLine?, endLine? }]`.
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
// Tutor steps are scripted per learner message: a step is only taken by a turn whose conversation contains that
// message, never by an unrelated turn of another test's project.
const scripts = new Map<string, ScriptedCall[][]>();
const requests: string[] = [];
const diagrams: object[] = [];
const generatorRequests: string[] = [];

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
    const generating = body.includes('"name":"submit_artifact"');
    if (generating) generatorRequests.push(body);
    const sentinel = [...scripts.keys()].find((key) => body.includes(key));
    const scripted = sentinel === undefined ? undefined : scripts.get(sentinel)?.shift();
    const calls = (generating ? [{ name: 'submit_artifact', args: diagrams.shift() ?? { type: 'diagram', source: 'flowchart LR\n a --> b', semanticSummary: 'Flusso verificato.' } }] : scripted ?? [ask]).map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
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

describe('G12 acceptance: citations taken from the project copy of the repository', () => {
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'mentat-g12-'));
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'g12@example.test', username: 'learner', password: 'a-long-g12-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    for (const role of ['tutor', 'artifact_generator'] as const) await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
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
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.importRepository(project.projectId, { commandId: newCommandId(), url: 'local:repo' });
    await expect.poll(async () => (await client.getProject(project.projectId)).repositoryImport?.status, { timeout: 60_000 }).toBe('completed');
    const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
  }

  it.each(['missing', 'directory', 'attachment'] as const)('T06: a %s reference is not code from the project copy', async (mistake) => {
    const marker = `Fonte da verificare ${mistake}`;
    const { projectId, sessionId } = await studyWithRepository(marker);
    const base = { sessionId, expectedActivationVersion: 1 };
    const original = 'La funzione parte dal doppio del ritardo.';
    const explain = (message: string, codeRefs: object[] = []): ScriptedCall => ({ name: 'explain', args: {
      conceptId: 'node-a', intent: 'Mostrare il calcolo', presentation: { message, codeRefs },
    } });
    const incorrect = mistake === 'directory' ? [{ path: 'src' }] : mistake === 'attachment' ? [{ path: 'allegati/appunto.txt' }] : [];
    scripts.set(marker, [[explain(original)], [explain('Codice non verificato.', incorrect)],
      [explain('La moltiplicazione precede la somma.', [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }])]]);
    const first = await client.sendTutorMessage(projectId, { ...base, commandId: newCommandId(), text: marker,
      attachments: [{ name: 'appunto.txt', contentBase64: Buffer.from('return ms * 11;').toString('base64') }] });
    await waitForEvent(projectId, first.seq, 'conversation_updated');
    const before = await client.getProject(projectId);
    const source = before.conversation!.entries.at(-1)!;
    expect(source.text).toBe(original);
    expect(before.attachments?.[0]?.logicalPath).toBe('allegati/appunto.txt');
    const choice = { ...base, commandId: newCommandId(), entryId: source.entryId, choice: 'code' as const };
    const receipt = await client.rephraseTutorEntry(projectId, choice);
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    expect(await client.rephraseTutorEntry(projectId, choice)).toEqual(receipt);
    const entries = (await client.getProject(projectId)).conversation!.entries;
    expect(entries.slice(0, -2)).toEqual(before.conversation!.entries);
    expect(entries.at(-2)).toMatchObject({ author: 'learner', choice: 'code', text: '↻ mostrami il codice', rephraseOf: source.entryId });
    expect(entries.at(-1)).toMatchObject({ author: 'tutor', rephraseOf: source.entryId, text: 'La moltiplicazione precede la somma.',
      citations: [{ kind: 'file', path: 'src/replica.ts', snapshotId: before.repositorySource!.snapshot.snapshotId, startLine: 2, endLine: 2, content: `  ${SECOND_LINE}` }] });
  }, 120_000);

  it('shows cited lines taken from the copy, not text written by the model', async () => {
    const { projectId, sessionId } = await studyWithRepository('Citation from the copy');
    // The model cites line 2 and also writes its own (wrong) version of that line in the message.
    scripts.set('Dove raddoppia?', [[{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: {
      message: 'Guarda la riga: return ms * 3; // inventata dal modello',
      codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }],
    } } }]]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Dove raddoppia?' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');

    const conversation = JSON.stringify((await client.getProject(projectId)).conversation);
    // The citation carries the real line from the project copy, with its path and number...
    expect(conversation).toContain(SECOND_LINE);
    expect(conversation).toContain('src/replica.ts');
    // ...without the byte order mark or the trailing carriage return of the source file.
    expect(conversation).not.toContain('\\uFEFF');
    expect(conversation).not.toContain('\uFEFF');
    expect(conversation).not.toMatch(/41_93;\\r/);
  }, 150_000);

  it('sends a wrong reference back to the tutor and publishes only the corrected citation', async () => {
    const { projectId, sessionId } = await studyWithRepository('Wrong reference');
    scripts.set('Mostrami il codice', [
      // Out of range: the file has three lines.
      [{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Riga sbagliata.', codeRefs: [{ path: 'src/replica.ts', startLine: 40, endLine: 42 }] } } }],
      [{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Riga corretta.', codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }] } } }],
    ]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mostrami il codice' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');

    const invocations = requests.filter((body) => body.includes('Mostrami il codice') && !body.includes('"name":"submit_artifact"'));
    // The producer was told the reference is wrong and asked to correct it.
    expect(invocations).toHaveLength(2);
    expect(invocations[1]).toMatch(/src\/replica\.ts/);
    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    const actions = entries.filter((entry) => entry.author === 'tutor' && entry.action !== undefined);
    expect(actions.map((entry) => entry.text)).toEqual(['Riga corretta.']);
    // Nothing from the rejected attempt is published as a citation.
    const published = JSON.stringify(await client.getProject(projectId)) + JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(published).not.toContain('Riga sbagliata.');
    expect(published).not.toMatch(/"startLine":\s*40/);
  }, 150_000);
  it('validates artifact references before publishing and corrects generated artifact references', async () => {
    const { projectId, sessionId } = await studyWithRepository('Artifact citations');
    // Artifact generations happen only in this test, so the generator counter is not shared with other tests.
    const firstGeneration = generatorRequests.length;
    const request = (path: string, message: string): ScriptedCall => ({ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: {
      message, artifacts: [{ type: 'diagram', goal: 'Mostra il ritardo', codeRefs: [{ path, startLine: 1, endLine: 2 }] }],
    } } });
    scripts.set('Mostra il diagramma del codice', [[request('node_modules/dep/index.js', 'Tentativo escluso.')], [request('missing.ts', 'Tentativo inesistente.')], [request('src/replica.ts', 'Artefatto ammesso.')]]);
    diagrams.push(
      { type: 'diagram', source: 'flowchart LR\n a --> b', semanticSummary: 'Artefatto respinto.', codeRefs: [{ path: 'src/replica.ts', startLine: 900 }] },
      { type: 'diagram', source: 'flowchart LR\n a --> b', semanticSummary: 'Artefatto corretto.', codeRefs: [{ path: 'src/replica.ts', startLine: 2, endLine: 2 }] },
    );
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mostra il diagramma del codice' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 60_000 }).toContain('Artefatto corretto.');
    const invocations = requests.filter((body) => body.includes('Mostra il diagramma del codice') && !body.includes('"name":"submit_artifact"'));
    expect(invocations).toHaveLength(3);
    expect(invocations[1]).toContain('[escluso:');
    expect(invocations[2]).toContain('missing.ts');
    expect(generatorRequests.slice(firstGeneration)).toHaveLength(2);
    expect(generatorRequests.at(-1)).toContain('src/replica.ts');
    const conversation = (await client.getProject(projectId)).conversation;
    const entry = conversation?.entries.find((entry) => entry.text === 'Artefatto ammesso.');
    expect(entry?.citations).toMatchObject([{ path: 'src/replica.ts', startLine: 1, endLine: 2, content: `export function ${SOURCE_MARKER}(ms: number): number {\n  ${SECOND_LINE}` }]);
    const artifact = entry?.artifacts?.[0];
    expect(artifact && 'note' in artifact ? artifact.citations : undefined).toEqual(expect.arrayContaining([expect.objectContaining({ path: 'src/replica.ts', startLine: 2, endLine: 2, content: `  ${SECOND_LINE}` })]));
    const published = JSON.stringify(await client.getProject(projectId)) + JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    for (const rejected of ['Tentativo escluso.', 'Tentativo inesistente.', 'Artefatto respinto.', EXCLUDED_MARKER]) expect(published).not.toContain(rejected);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const erased = JSON.stringify(await client.getProject(projectId)) + JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(erased).not.toContain(SOURCE_MARKER);
    expect(erased).not.toContain(SECOND_LINE);
    expect(erased).not.toContain('Artefatto ammesso.');
  }, 150_000);
  it('keeps ask citations tied to the imported copy and scopes file reading and erasure to the owner', async () => {
    const { projectId, sessionId } = await studyWithRepository('Immutable ask citation');
    scripts.set('Cita la copia', [[{ name: 'ask', args: { conceptId: 'node-a', intent: 'Check', presentation: {
      message: 'Quale riga cambia?', codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 2 }, { path: 'src' }],
    }, response: { kind: 'free_text' } } }]]);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Cita la copia' });
    await waitForEvent(projectId, receipt.seq, 'conversation_updated');
    const citations = (await client.getProject(projectId)).conversation?.entries.at(-1)?.citations;
    expect(citations).toMatchObject([
      { path: 'src/replica.ts', kind: 'file', startLine: 1, endLine: 2, content: `export function ${SOURCE_MARKER}(ms: number): number {\n  ${SECOND_LINE}` },
      { path: 'src', kind: 'directory' },
    ]);
    expect(citations?.[1]).not.toHaveProperty('content');
    const source = join(root, 'learner', 'repo');
    writeFileSync(join(source, 'src', 'replica.ts'), 'export const changed = 12345;\n');
    execFileSync('git', ['add', '.'], { cwd: source, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'changed fixture'], { cwd: source, stdio: 'ignore' });
    expect((await client.readRepositoryFile(projectId, 'src/replica.ts')).content).toContain(SECOND_LINE);
    expect((await client.getProject(projectId)).conversation?.entries.at(-1)?.citations).toEqual(citations);
    const other = await client.createAccount({ email: 'g12-other@example.test', password: 'a-long-g12-other-password', birthYear: 1995 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-g12-other-password' }) });
    expect(login.status).toBe(200);
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    for (const route of [`/api/projects/${projectId}`, `/api/projects/${projectId}/events/history`, `/projects/${projectId}/repository?path=src/replica.ts`]) {
      const response = await fetch(`${environment.baseUrl}${route}`, { headers: { cookie: otherCookie } });
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain(SOURCE_MARKER);
    }
    expect(await environment.runCli(['erase', '--project', projectId])).toBe('Project erased.');
    await expect(client.getProject(projectId)).rejects.toMatchObject({ status: 404 });
    expect((await authenticatedFetch(`${environment.baseUrl}/projects/${projectId}/repository?path=src/replica.ts`)).status).toBe(404);
  }, 150_000);
});

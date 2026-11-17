// Acceptance tests written by the orchestrator BEFORE the implementation of T06.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = {
  name: 'ask',
  args: { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Che cosa succede se la replica è in ritardo?' }, response: { kind: 'free_text' } },
};
const explain = (message: string): ScriptedCall => ({
  name: 'explain',
  args: { conceptId: 'node-a', intent: 'Explain', presentation: { message } },
});

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
// One entry per provider invocation; an empty array means "the model answered without calling any tool".
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];
const generatorRequests: string[] = [];
// ASSUMPTIONS to adapt (and log) if the real contract differs: the generator role name, and the generator output
// shape { type, source, semanticSummary }. The behaviour asserted below must not change.
const ARTIFACT_ROLE = 'artifact_generator';
const validDiagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
const forbiddenDiagram = { type: 'diagram', source: 'flowchart LR\n  a[Primario] --> b[Replica]\n  click a "https://example.test/tracking"', semanticSummary: 'Diagramma con un collegamento esterno.' };
const diagrams: object[] = [];
const explainWithDiagram = (message: string): ScriptedCall => ({
  name: 'explain',
  args: { conceptId: 'node-a', intent: 'Explain', presentation: { message, artifacts: [{ type: 'diagram', goal: 'Mostrare il flusso delle scritture verso la replica' }] } },
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    // A request offering a tool whose name mentions "diagram" is the artifact generator, not the Tutor.
    const offered = (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? [];
    const generatorTool = offered.find((tool) => /diagram|artifact/i.test(tool.function.name) && !['ask', 'explain'].includes(tool.function.name));
    if (generatorTool && offered.every((tool) => tool.function.name !== 'explain')) generatorRequests.push(body);
    const script = generatorTool && offered.every((tool) => tool.function.name !== 'explain')
      ? [{ name: generatorTool.function.name, args: diagrams.shift() ?? validDiagram }]
      : scripts.shift() ?? [ask];
    const calls = script.map((call, index) => ({ index, id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
    const delta = calls.length > 0 ? { tool_calls: calls } : { content: 'Rispondo senza usare strumenti.' };
    const finish = calls.length > 0 ? 'tool_calls' : 'stop';
    const chunk = (payload: object) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', ...payload })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ choices: [{ index: 0, delta, finish_reason: null }] }));
    response.write(chunk({ choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 40, completion_tokens: 9, total_tokens: 49 } }));
    response.end('data: [DONE]\n\n');
  });
});

async function waitForEvent(projectId: string, after: number, name: string): Promise<void> {
  const controller = new AbortController();
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { headers: { cookie }, signal: controller.signal });
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }
}

async function startStudy(topic: string): Promise<{ projectId: string; sessionId: string }> {
  const creation = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Understand replicas', expectedCapabilities: 'Reason about lag' } });
  await waitForEvent(creation.projectId, creation.seq, 'project_created');
  const activation = await client.activateSession(creation.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
  return { projectId: creation.projectId, sessionId: activation.refs.sessionId! };
}

async function say(projectId: string, sessionId: string, text: string): Promise<void> {
  const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
  await waitForEvent(projectId, receipt.seq, 'conversation_updated');
}

describe('T06 acceptance: generated diagrams are shown only after the checks', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't06@example.test', password: 'a-t06-acceptance-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    await client.configureModel({ role: ARTIFACT_ROLE as 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor');
    if (!disclosure) throw new Error('Missing tutor disclosure.');
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('attaches a checked diagram to the message that asked for it, with its text description', async () => {
    const { projectId, sessionId } = await startStudy('Checked diagram');
    scripts.push([explainWithDiagram('La replica riceve le scritture dal primario.')]);
    await say(projectId, sessionId, 'Mostrami come arrivano le scritture');

    const deadline = Date.now() + 60_000;
    let visible = '';
    while (Date.now() < deadline) {
      visible = JSON.stringify((await client.getProject(projectId)).conversation);
      if (visible.includes(validDiagram.semanticSummary)) break;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    // The message is there, and the accepted diagram reaches the learner with the description for screen readers.
    expect(visible).toContain('La replica riceve le scritture dal primario.');
    expect(visible).toContain(validDiagram.semanticSummary);
    expect(visible).toContain('primario[Primario] --> replica[Replica]');
    expect(generatorRequests).toHaveLength(1);
  }, 120_000);

  it('never shows a diagram with a link: after three attempts the learner gets the text alone', async () => {
    const { projectId, sessionId } = await startStudy('Rejected diagram');
    const firstGeneratorRequest = generatorRequests.length;
    // The generator keeps producing a diagram with a `click` link: every attempt must be rejected.
    diagrams.push(forbiddenDiagram, forbiddenDiagram, forbiddenDiagram, forbiddenDiagram);
    scripts.push([explainWithDiagram('Ecco il percorso delle scritture.')]);
    await say(projectId, sessionId, 'Fammi vedere un diagramma');

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && generatorRequests.length - firstGeneratorRequest < 3) await new Promise((resolve) => setTimeout(resolve, 250));
    // Give a fourth attempt the chance to happen: it must not.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(generatorRequests.length - firstGeneratorRequest).toBe(3);
    diagrams.length = 0;

    const snapshot = JSON.stringify(await client.getProject(projectId));
    const history = JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(snapshot).toContain('Ecco il percorso delle scritture.');
    for (const published of [snapshot, history]) {
      expect(published).not.toContain('https://example.test/tracking');
      expect(published).not.toContain('click a');
    }
  }, 120_000);
  it('checks and attaches a fixed chart through the real worker', async () => {
    const { projectId, sessionId } = await startStudy('Checked chart');
    const chart = { type: 'chart', source: JSON.stringify({ data: { values: [{ x: 'A', y: 2 }, { x: 'B', y: 4 }] }, mark: 'bar', encoding: { x: { field: 'x', type: 'nominal' }, y: { field: 'y', type: 'quantitative' } } }), semanticSummary: 'B ha un valore doppio di A.' };
    diagrams.push(chart);
    scripts.push([{ name: 'explain', args: { conceptId: 'node-a', intent: 'Compare', presentation: { message: 'Confrontiamo A e B.', artifacts: [{ type: 'chart', goal: 'Confrontare due valori' }] } } }]);
    await say(projectId, sessionId, 'Fammi vedere il confronto');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 60_000 }).toContain(chart.semanticSummary);
    const published = JSON.stringify((await client.getProject(projectId)).conversation);
    expect(published).toContain('<svg');
    expect(published).toContain('Controllato che funzioni, non che sia corretto');
  }, 120_000);
  it.each([
    ['sequence', 'sequenceDiagram\n A->>B: Richiesta\n B-->>A: Risposta'],
    ['state', 'stateDiagram-v2\n [*] --> Aperta\n Aperta --> Chiusa: fine'],
    ['class', 'classDiagram\n Animale <|-- Cane'],
    ['ER', 'erDiagram\n LEARNER ||--o{ PROJECT : possiede'],
  ])('accepts the explicitly supported %s diagram', async (kind, source) => {
    const { projectId, sessionId } = await startStudy(`Diagram ${kind}`);
    const semanticSummary = `Descrizione del diagramma ${kind}.`;
    diagrams.push({ type: 'diagram', source, semanticSummary });
    scripts.push([explainWithDiagram(`Diagramma ${kind}.`)]);
    const previous = generatorRequests.length;
    await say(projectId, sessionId, 'Mostra');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 60_000 }).toContain(semanticSummary);
    expect(generatorRequests.length - previous).toBe(1);
  }, 120_000);
  it('forcibly terminates a stuck bounded child and the worker completes another real job', async () => {
    const { projectId, sessionId } = await startStudy('Stuck diagram child');
    const first = generatorRequests.length;
    diagrams.push(validDiagram, validDiagram);
    scripts.push([explainWithDiagram('Il controllo isolato non blocca il worker.')]);
    await say(projectId, sessionId, 'Mostra');
    let stoppedPid: number | undefined;
    try {
      await expect.poll(async () => {
        for (const directory of await readdir('/proc')) {
          if (!/^\d+$/.test(directory)) continue;
          try {
            const command = await readFile(`/proc/${directory}/cmdline`, 'utf8');
            if (!command.includes('artifact-child.mjs')) continue;
            const environmentVariables = await readFile(`/proc/${directory}/environ`, 'utf8');
            if (!environmentVariables.includes(environment.databaseUrl)) continue;
            expect(command).toContain('--max-old-space-size=256');
            expect(command).toContain('--disallow-code-generation-from-strings');
            stoppedPid = Number(directory);
            process.kill(stoppedPid, 'SIGSTOP');
            return true;
          } catch { /* The process may finish between reading its command and environment. */ }
        }
        return false;
      }, { timeout: 10_000, interval: 10 }).toBe(true);
      await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 35_000 }).toContain(validDiagram.semanticSummary);
      expect(generatorRequests.length - first).toBe(2);
      const next = await startStudy('Worker survived isolated timeout');
      scripts.push([explainWithDiagram('Il lavoro successivo si conclude.')]);
      await say(next.projectId, next.sessionId, 'Mostra ancora');
      await expect.poll(async () => JSON.stringify((await client.getProject(next.projectId)).conversation), { timeout: 60_000 }).toContain(validDiagram.semanticSummary);
    } finally {
      if (stoppedPid) { try { process.kill(stoppedPid, 'SIGKILL'); } catch { /* Already forcibly terminated by its parent. */ } }
    }
  }, 120_000);
});

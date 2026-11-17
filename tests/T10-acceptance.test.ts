// Acceptance tests written by the orchestrator BEFORE the implementation of T10.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumptions to adapt (and log): the Tutor action is `artifact` with `args.artifact = { type: 'steps', steps: [{ text }] }`
// or `{ type: 'compare', alternatives: string[], criteria: string[], cells: string[][] }` (criteria x alternatives); the
// published block appears in `entry.artifacts`; the reached step is recorded with
// `client.recordArtifactInteraction(projectId, { commandId, artifactId, step })` and read back from the snapshot.
// The behaviour asserted below must not change.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
const ask: ScriptedCall = {
  name: 'ask',
  args: { conceptId: 'node-a', intent: 'Check understanding', presentation: { message: 'Che cosa succede se la replica è in ritardo?' }, response: { kind: 'free_text' } },
};

let environment: TestEnvironment;
let client: MentatClient;
let baseUrl = '';
let cookie = '';
// One entry per provider invocation; an empty array means "the model answered without calling any tool".
const scripts: ScriptedCall[][] = [];
const requests: string[] = [];
const generatorRequests: string[] = [];
let pausedTutor: { requested(): void; release: Promise<void> } | undefined;
// ASSUMPTIONS to adapt (and log) if the real contract differs: the generator role name, and the generator output
// shape { type, source, semanticSummary }. The behaviour asserted below must not change.
const ARTIFACT_ROLE = 'artifact_generator';
const validDiagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
const forbiddenDiagram = { type: 'diagram', source: 'flowchart LR\n  a[Primario] --> b[Replica]\n  click a "https://example.test/tracking"', semanticSummary: 'Diagramma con un collegamento esterno.' };
const diagrams: object[] = [];
const explainWithDiagram = (message: string, goal = 'Mostrare il flusso delle scritture verso la replica'): ScriptedCall => ({
  name: 'explain',
  args: { conceptId: 'node-a', intent: 'Explain', presentation: { message, artifacts: [{ type: 'diagram', goal }] } },
});

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    requests.push(body);
    // A request offering a tool whose name mentions "diagram" is the artifact generator, not the Tutor.
    const offered = (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? [];
    const generatorTool = offered.find((tool) => /diagram|artifact/i.test(tool.function.name) && !['ask', 'explain'].includes(tool.function.name));
    if (generatorTool && offered.every((tool) => tool.function.name !== 'explain')) generatorRequests.push(body);
    const script = generatorTool && offered.every((tool) => tool.function.name !== 'explain')
      ? [{ name: generatorTool.function.name, args: diagrams.shift() ?? validDiagram }]
      : scripts.shift() ?? [ask];
    const gate = pausedTutor;
    if (gate && !generatorTool) {
      pausedTutor = undefined;
      gate.requested();
      await gate.release;
    }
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

function connect() {
  baseUrl = environment.baseUrl ?? '';
  client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
}

describe('T10 acceptance: step-by-step explanations and complete comparisons are Mentat components', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't10@example.test', password: 'a-t10-acceptance-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    connect();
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

  const steps = { type: 'steps', steps: [{ text: 'Il primario riceve la scrittura.' }, { text: 'Il primario la registra nel log.' }, { text: 'La replica applica il log con ritardo.' }] };
  const artifactAction = (message: string, artifact: object): ScriptedCall => ({ name: 'artifact', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message }, artifact } });

  it('publishes a checked steps block with its message, and the reached step survives a reload without producing evidence', async () => {
    const { projectId, sessionId } = await startStudy('Steps');
    scripts.push([artifactAction('Seguiamo una scrittura passo per passo.', steps)]);
    await say(projectId, sessionId, 'Spiegami la replica a passi');
    const published = (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === 'Seguiamo una scrittura passo per passo.');
    const block = published?.artifacts?.[0];
    expect(block).toMatchObject({ type: 'steps', status: 'ready' });
    const visible = JSON.stringify(block);
    for (const step of steps.steps) expect(visible).toContain(step.text);
    // The text description is composed by code, not written by the model.
    expect(block).toHaveProperty('semanticSummary');
    expect(String((block as { semanticSummary?: string }).semanticSummary)).toMatch(/3/);

    await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: block!.artifactId, step: 2 });
    const reloaded = JSON.stringify((await client.getProject(projectId)).conversation?.entries.find((entry) => entry.entryId === published!.entryId));
    expect(reloaded).toMatch(/"step":\s*2/);
    const history = await client.getProjectEventHistory(projectId, undefined, 200);
    expect(history.events.some((event) => event.type.includes('evidence') || event.type === 'exercise_evaluation_completed')).toBe(false);
  }, 120_000);

  it('sends an incomplete comparison back to the Tutor within its correction budget and publishes only the complete table', async () => {
    const { projectId, sessionId } = await startStudy('Compare');
    const firstRequest = requests.length;
    const alternatives = ['Replica sincrona', 'Replica asincrona'];
    const criteria = ['Latenza delle scritture', 'Perdita di dati possibile'];
    scripts.push(
      [artifactAction('Tabella con un buco.', { type: 'compare', alternatives, criteria, cells: [['Alta', ''], ['Nessuna', 'Sì']] })],
      [artifactAction('Tabella completa.', { type: 'compare', alternatives, criteria, cells: [['Alta', 'Bassa'], ['Nessuna', 'Sì']] })],
    );
    await say(projectId, sessionId, 'Confronta le due repliche');
    const tutorRequests = requests.slice(firstRequest).filter((body) => body.includes('"explain"'));
    expect(tutorRequests).toHaveLength(2);
    const entries = (await client.getProject(projectId)).conversation?.entries ?? [];
    const visible = JSON.stringify(entries);
    expect(visible).not.toContain('Tabella con un buco.');
    const table = entries.find((entry) => entry.text === 'Tabella completa.')?.artifacts?.[0];
    expect(table).toMatchObject({ type: 'compare', status: 'ready' });
    for (const text of [...alternatives, ...criteria, 'Bassa']) expect(JSON.stringify(table)).toContain(text);
  }, 120_000);
});

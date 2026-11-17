// Acceptance tests written by the orchestrator BEFORE the implementation of T08.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumptions to adapt (and log): the Tutor asks for it with the `artifact` action and
// `args.artifact = { type: 'interactive_chart', goal }`; the generator answers with the T06 shape
// `{ type, source, semanticSummary }` where `source` is a Vega-Lite spec whose `params` bind the controls; the published
// artifact exposes its controls and the result of the deterministic sample. The behaviour asserted below must not change.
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

describe('T08 acceptance: interactive charts recompute locally and are proven on a deterministic sample', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't08@example.test', password: 'a-t08-acceptance-password', birthYear: 1990 }) });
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

  const askChart = (message: string): ScriptedCall => ({ name: 'artifact', args: { conceptId: 'node-a', intent: 'Explore', presentation: { message }, artifact: { type: 'interactive_chart', goal: 'Mostrare come il ritardo cresce con il carico' } } });
  const chartWith = (bind: object, effective = true) => ({
    type: 'interactive_chart',
    source: JSON.stringify({
      params: [{ name: 'carico', value: 2, bind }],
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
      transform: [{ calculate: effective ? 'datum.x * carico' : 'datum.x * 2', as: 'ritardo' }],
      mark: 'line',
      // The y domain is fixed: an axis that rescales itself would draw the same marks for every slider value.
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 20] } } },
    }),
    semanticSummary: 'Il ritardo cresce con il carico.',
  });
  const fixedChart = {
    type: 'chart',
    source: JSON.stringify({
      data: { values: [{ x: 1, ritardo: 2 }, { x: 2, ritardo: 4 }, { x: 3, ritardo: 6 }, { x: 4, ritardo: 8 }] },
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'ritardo', type: 'quantitative' } },
    }),
    semanticSummary: 'Il ritardo cresce con il carico.',
  };

  it('publishes a chart with one slider only after the sample proves the slider changes the data marks', async () => {
    const { projectId, sessionId } = await startStudy('Interactive chart');
    const generatorBefore = generatorRequests.length;
    diagrams.push(chartWith({ input: 'range', min: 1, max: 5, step: 1 }));
    scripts.push([askChart('Muovi il carico e guarda il ritardo.')]);
    await say(projectId, sessionId, 'Fammi esplorare il ritardo');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 90_000 }).toContain('Il ritardo cresce con il carico.');
    const artifact = (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []).find((entry) => entry.type === 'interactive_chart');
    expect(artifact).toMatchObject({ type: 'interactive_chart', status: 'ready' });
    // Five slider positions (all of them, up to 25) were checked, and only the deterministic sample is claimed.
    expect(JSON.stringify(artifact)).toMatch(/carico/);
    expect(generatorRequests.length - generatorBefore).toBe(1);
    const measurements = environment.logs.split('\n').filter((line) => line.startsWith('{') && line.includes('"event":"artifact_checked"') && line.includes('interactive_chart')).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(measurements).toContainEqual(expect.objectContaining({ type: 'interactive_chart', states: expect.any(Number) }));
    expect(Number(measurements.at(-1)!.states)).toBeGreaterThanOrEqual(5);
  }, 150_000);

  it('rejects ineffective sliders and unsupported controls, then falls back to the fixed chart with a note', async () => {
    const { projectId, sessionId } = await startStudy('Interactive chart fallback');
    const generatorBefore = generatorRequests.length;
    // A checkbox is not an admitted control; a slider that moves nothing is rejected too.
    // The fourth answer is the fixed chart of the same goal requested after the three interactive attempts.
    diagrams.push(chartWith({ input: 'checkbox' }), chartWith({ input: 'range', min: 1, max: 5, step: 1 }, false), chartWith({ input: 'checkbox' }), fixedChart);
    scripts.push([askChart('Proviamo un grafico interattivo.')]);
    await say(projectId, sessionId, 'Grafico interattivo, per favore');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain('Il grafico interattivo non è riuscito: ecco una versione fissa');
    // Three interactive attempts, then the fixed chart with the same goal.
    expect(generatorRequests.length - generatorBefore).toBeGreaterThanOrEqual(4);
    expect(generatorRequests.slice(generatorBefore + 3).join('')).toContain('Mostrare come il ritardo cresce con il carico');
    const artifacts = (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []) ?? [];
    expect(artifacts.some((entry) => entry.type === 'interactive_chart' && entry.status === 'ready')).toBe(false);
  }, 180_000);
});

// Public-API tests for T08: sample size, control limits, both fallback phases, ArtifactEvents of the control values,
// Tutor context and erasure. Provider and generator are scripted at the system boundary.
import { once } from 'node:events';
import { createServer } from 'node:http';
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
const diagrams: object[] = [];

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

describe('T08: interactive chart controls, sample, fallbacks and saved values', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't08-api@example.test', password: 'a-t08-api-password', birthYear: 1990 }) });
    expect(bootstrap.status).toBe(201);
    cookie = bootstrap.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    connect();
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('Missing endpoint credential.');
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    await client.configureModel({ role: ARTIFACT_ROLE as 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
    // Every provider role that receives learner content needs its own accepted disclosure, the artifact generator included.
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  const askChart = (message: string): ScriptedCall => ({ name: 'artifact', args: { conceptId: 'node-a', intent: 'Explore', presentation: { message }, artifact: { type: 'interactive_chart', goal: 'Mostrare come il ritardo cresce con il carico' } } });
  const slider = { input: 'range', min: 1, max: 5, step: 1 };
  const menu = { input: 'select', options: ['a', 'b'] };
  const chart = (params: object[], calculate: string, domain = [0, 40], more: object[] = []) => ({
    type: 'interactive_chart',
    source: JSON.stringify({
      params,
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
      transform: [{ calculate, as: 'ritardo' }, ...more],
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain } } },
    }),
    semanticSummary: 'Il ritardo dipende dai controlli.',
  });
  const fixed = { type: 'chart', source: JSON.stringify({ data: { values: [{ x: 1, y: 2 }, { x: 2, y: 4 }] }, mark: 'line', encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } } }), semanticSummary: 'Versione fissa del ritardo.' };
  const measurements = () => environment.logs.split('\n').filter((line) => line.startsWith('{') && line.includes('"event":"artifact_checked"')).map((line) => JSON.parse(line) as Record<string, unknown>);
  const chartOf = async (projectId: string) => (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []).find((entry) => entry.type !== 'steps' && entry.type !== 'compare' && entry.type !== 'predict');

  it('samples a slider and a menu, saves the learner values as ArtifactEvents, hands them to the Tutor as context and erases them with the session', async () => {
    const { projectId, sessionId } = await startStudy('Chart with two controls');
    diagrams.push(chart([{ name: 'carico', value: 2, bind: slider }, { name: 'serie', value: 'a', bind: menu }], 'datum.x * carico * (serie == "a" ? 1 : 2)'));
    scripts.push([askChart('Muovi carico e serie.')]);
    const measuredBefore = measurements().length;
    await say(projectId, sessionId, 'Voglio due controlli');
    await expect.poll(async () => (await chartOf(projectId))?.status, { timeout: 90_000 }).toBe('ready');
    const artifact = (await chartOf(projectId))!;
    expect(artifact).toMatchObject({
      type: 'interactive_chart',
      controls: [{ kind: 'slider', name: 'carico', min: 1, max: 5, step: 1, initial: 2 }, { kind: 'menu', name: 'serie', options: ['a', 'b'], initial: 'a' }],
      sampledStates: 7,
    });
    // Only the deterministic sample is claimed, never correctness.
    expect(artifact.note).toBe('Supera il campione deterministico di 7 stati: controllato che funzioni, non che sia corretto');
    // Number of states and time per phase are recorded.
    expect(measurements().slice(measuredBefore)).toContainEqual(expect.objectContaining({ type: 'interactive_chart', states: 7, outcome: 'accepted', claim: 'supera il campione deterministico', compileMs: expect.any(Number), parseMs: expect.any(Number), statesMs: expect.any(Number), renderMs: expect.any(Number), generationMs: expect.any(Number), validationMs: expect.any(Number), totalMs: expect.any(Number) }));

    const first = await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: { carico: 4, serie: 'b' } });
    const second = await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: { carico: 3, serie: 'a' } });
    expect([first.version, second.version]).toEqual([1, 2]);
    // Values must be a state of the chart: every control, slider positions on the grid, menu options.
    const invalid: Record<string, number | string>[] = [{ carico: 4 }, { carico: 2.5, serie: 'a' }, { carico: 9, serie: 'a' }, { carico: 2, serie: 'z' }, { carico: 2, serie: 'a', extra: 1 }];
    for (const values of invalid) {
      await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values })).rejects.toMatchObject({ status: 400 });
    }
    await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: '00000000-0000-4000-8000-000000000000', values: { carico: 2, serie: 'a' } })).rejects.toMatchObject({ status: 404 });
    expect(await chartOf(projectId)).toMatchObject({ values: { carico: 3, serie: 'a' }, version: 2 });

    const nextRequest = requests.length;
    scripts.push([ask]);
    await say(projectId, sessionId, 'Continuiamo');
    expect(requests.slice(nextRequest).find((body) => body.includes('"explain"')) ?? '').toMatch(/\\"values\\":\{[^}]*\\"carico\\":3[^}]*\},\\"version\\":2/);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.some((event) => event.type.includes('evidence') || event.type === 'exercise_evaluation_completed')).toBe(false);

    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const database = createDatabase(environment.databaseUrl);
    try {
      expect((await database.pool.query('SELECT count(*)::int AS n FROM artifact_events WHERE chart_id=$1', [artifact.artifactId])).rows[0]).toEqual({ n: 0 });
    } finally { await database.pool.end(); }
  }, 180_000);

  it('samples extremes, the initial value and five interior positions of a long slider', async () => {
    const { projectId, sessionId } = await startStudy('Chart with a long slider');
    diagrams.push(chart([{ name: 'carico', value: 40, bind: { input: 'range', min: 0, max: 100, step: 1 } }], 'datum.x * carico / 10', [0, 40]));
    scripts.push([askChart('Un grafico con molte posizioni.')]);
    await say(projectId, sessionId, 'Slider lungo');
    await expect.poll(async () => (await chartOf(projectId))?.status, { timeout: 90_000 }).toBe('ready');
    // Initial, minimum, maximum and the interior positions 17, 33, 50, 67, 83; «all at minimum/maximum» repeat single states.
    expect(await chartOf(projectId)).toMatchObject({ type: 'interactive_chart', sampledStates: 8 });
  }, 150_000);

  it('refuses controls outside the allowed limits and falls back to the fixed chart, then to text, inside six counted attempts', async () => {
    const { projectId, sessionId } = await startStudy('Chart limits');
    const before = generatorRequests.length;
    const measuredBefore = measurements().length;
    diagrams.push(
      chart([{ name: 'carico', value: 2, bind: { input: 'range', min: 0, max: 1000, step: 1 } }], 'datum.x * carico'),
      chart([{ name: 'serie', value: 'a', bind: { input: 'select', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] } }], 'datum.x * 2'),
      chart([{ name: 'zona', select: 'interval' }], 'datum.x * 2'),
      // The fixed phase must be a chart without controls: a chart that still has sliders, an address, a wrong output type are refused.
      { ...chart([{ name: 'carico', value: 2, bind: slider }], 'datum.x * carico'), type: 'chart' },
      { ...fixed, source: JSON.stringify({ data: { url: 'https://example.test/data.json' }, mark: 'line' }) },
      { ...fixed, type: 'diagram' },
    );
    scripts.push([askChart('Limiti dei controlli.')]);
    await say(projectId, sessionId, 'Limiti');
    await expect.poll(async () => (await chartOf(projectId))?.status, { timeout: 150_000 }).toBe('fallback');
    const artifact = (await chartOf(projectId))!;
    expect(artifact.note).toBe('Non è stato possibile preparare il grafico, nemmeno in versione fissa. Prosegui con il testo.');
    expect(artifact).not.toHaveProperty('source');
    // Three interactive attempts and three fixed attempts, none hidden.
    const requestsForArtifact = generatorRequests.slice(before);
    expect(requestsForArtifact).toHaveLength(6);
    const phases = requestsForArtifact.map((body) => (/\\"type\\":\\"(\w+)\\"/.exec(body) ?? [])[1]);
    expect(phases).toEqual(['interactive_chart', 'interactive_chart', 'interactive_chart', 'chart', 'chart', 'chart']);
    const outcomes = measurements().slice(measuredBefore).filter((entry) => entry.outcome === 'refused');
    expect(outcomes.map((entry) => [entry.attempt, entry.type, entry.rule])).toEqual([
      [1, 'interactive_chart', 'slider_invalid'], [2, 'interactive_chart', 'menu_invalid'], [3, 'interactive_chart', 'control_not_allowed'],
      [4, 'chart', 'controls_count'], [5, 'chart', 'data_not_inline'], [6, 'chart', 'invalid_output'],
    ]);
    expect(outcomes.map((entry) => entry.fallback)).toEqual([false, false, true, false, false, true]);
  }, 240_000);

  it('rejects a slider without effect, a non finite state and an empty state, and publishes the fixed chart of the same goal with its note', async () => {
    const { projectId, sessionId } = await startStudy('Chart broken states');
    const measuredBefore = measurements().length;
    const generatorBefore = generatorRequests.length;
    diagrams.push(
      chart([{ name: 'carico', value: 2, bind: slider }], 'datum.x * 2'),
      // Only the minimum of the slider divides by zero: the initial state alone would pass.
      chart([{ name: 'carico', value: 2, bind: { input: 'range', min: 0, max: 4, step: 1 } }], '10 / carico'),
      chart([{ name: 'carico', value: 2, bind: slider }], 'datum.x * carico', [0, 40], [{ filter: 'carico < 4' }]),
      fixed,
    );
    scripts.push([askChart('Stati rotti.')]);
    await say(projectId, sessionId, 'Stati rotti');
    await expect.poll(async () => (await chartOf(projectId))?.status, { timeout: 150_000 }).toBe('ready');
    const artifact = (await chartOf(projectId))!;
    expect(artifact).toMatchObject({ type: 'chart', semanticSummary: 'Versione fissa del ritardo.' });
    expect(artifact.note).toMatch(/^Il grafico interattivo non è riuscito: ecco una versione fissa/);
    expect(artifact).not.toHaveProperty('controls');
    expect(measurements().slice(measuredBefore).map((entry) => [entry.attempt, entry.type, entry.outcome, entry.rule])).toEqual([
      [1, 'interactive_chart', 'refused', 'control_without_effect'], [2, 'interactive_chart', 'refused', 'non_finite_data'],
      [3, 'interactive_chart', 'refused', 'no_visible_marks'], [4, 'chart', 'accepted', 'accepted'],
    ]);
    // The fixed chart is requested for the same goal as the interactive attempts.
    expect(generatorRequests.length - generatorBefore).toBeGreaterThanOrEqual(4);
    expect(generatorRequests.slice(generatorBefore + 3).join('')).toContain('Mostrare come il ritardo cresce con il carico');
    // The fixed chart carries no controls to record.
    await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: { carico: 2 } })).rejects.toMatchObject({ status: 400 });
  }, 240_000);

  it('accepts as saved values every decimal position of a slider and the longest allowed menu option, and still refuses what is off the grid', async () => {
    const { projectId, sessionId } = await startStudy('Chart decimal grid');
    const longOption = 'o'.repeat(200);
    diagrams.push(chart([{ name: 'carico', value: 0.5, bind: { input: 'range', min: 0, max: 1, step: 0.1 } }, { name: 'serie', value: longOption, bind: { input: 'select', options: [longOption, 'b'] } }], 'datum.x * carico + (serie == "b" ? 1 : 0)', [0, 6]));
    scripts.push([askChart('Posizioni decimali.')]);
    await say(projectId, sessionId, 'Posizioni decimali');
    await expect.poll(async () => (await chartOf(projectId))?.status, { timeout: 90_000 }).toBe('ready');
    const artifact = (await chartOf(projectId))!;
    expect(artifact).toMatchObject({ type: 'interactive_chart', controls: [{ kind: 'slider', name: 'carico', step: 0.1, initial: 0.5 }, { kind: 'menu', name: 'serie', options: [longOption, 'b'] }] });
    // 0.3 and 0.7 are not multiples of 0.1 in binary floating point, yet they are positions of the slider.
    for (const [index, carico] of [0.3, 0.7, 1].entries()) {
      const receipt = await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: { carico, serie: longOption } });
      expect(receipt.version).toBe(index + 1);
    }
    await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: artifact.artifactId, values: { carico: 0.35, serie: longOption } })).rejects.toMatchObject({ status: 400 });
    expect(await chartOf(projectId)).toMatchObject({ values: { carico: 1, serie: longOption }, version: 3 });
  }, 240_000);
});

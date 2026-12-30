// Public-API tests for T13: the result of a prediction and its visuals stay
// out of the snapshot and of the event history until the first choice, the checked visuals (or their fallback note) then
// appear with the explanation, the choice is final and versioned, the Tutor receives it as context only, and erasure reaches it.
// Provider and generator are scripted at the system boundary.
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
const ARTIFACT_ROLE = 'artifact_generator';
const validDiagram = { type: 'diagram', source: 'flowchart LR\n  primario[Primario] --> replica[Replica]', semanticSummary: 'Il primario invia le scritture alla replica.' };
const forbiddenDiagram = { type: 'diagram', source: 'flowchart LR\n  a[Primario] --> b[Replica]\n  click a "https://example.test/tracking"', semanticSummary: 'Diagramma con un collegamento esterno.' };
const diagrams: object[] = [];

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    requests.push(body);
    // The generator is offered one submission tool and never the Tutor's `explain`.
    const offered = (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? [];
    const tutor = offered.some((tool) => tool.function.name === 'explain');
    const generatorTool = tutor ? undefined : offered.find((tool) => /diagram|artifact/i.test(tool.function.name));
    const script = generatorTool ? [{ name: generatorTool.function.name, args: diagrams.shift() ?? validDiagram }] : scripts.shift() ?? [ask];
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

async function say(projectId: string, sessionId: string, text: string, expectedActivationVersion = 1): Promise<void> {
  const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion, text });
  await waitForEvent(projectId, receipt.seq, 'conversation_updated');
}

function connect() {
  baseUrl = environment.baseUrl ?? '';
  client = new MentatClient({ baseUrl, fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set('cookie', cookie); return fetch(input, { ...init, headers }); } });
}

describe('T13: the result of a prediction, its visuals and the locked choice', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    const code = await createBootstrapCode(environment);
    const bootstrap = await fetch(`${baseUrl}/api/auth/bootstrap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, email: 't13-api@example.test', password: 'a-t13-api-password', birthYear: 1990 }) });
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

  const REVEAL = 'La replica resta indietro di circa 200 ms.';
  const three = ['Nessuno', 'Circa 200 ms', 'Diversi secondi'];
  type Reveal = { text: string; artifacts?: object[]; chart?: object };
  const predictAction = (message: string, reveal: Reveal, options: string[] = three): ScriptedCall => ({
    name: 'artifact',
    args: { conceptId: 'node-a', intent: 'Predict', presentation: { message }, artifact: { type: 'predict', question: 'Quanto ritardo vedrà la replica?', options, reveal } },
  });
  const slider = { input: 'range', min: 1, max: 5, step: 1 };
  const interactive = {
    type: 'interactive_chart',
    source: JSON.stringify({
      params: [{ name: 'carico', value: 2, bind: slider }],
      data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
      transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
      mark: 'line',
      encoding: { x: { field: 'x', type: 'quantitative', scale: { domain: [0, 5] } }, y: { field: 'ritardo', type: 'quantitative', scale: { domain: [0, 40] } } },
    }),
    semanticSummary: 'Il ritardo cresce con il carico.',
  };
  const entryOf = async (projectId: string, message: string) => (await client.getProject(projectId)).conversation?.entries.find((entry) => entry.text === message);
  const blockOf = async (projectId: string, message: string) => {
    const block = (await entryOf(projectId, message))?.artifacts?.[0];
    if (block?.type !== 'predict') throw new Error('The prediction block is missing.');
    return block;
  };
  const visualStatuses = async (projectId: string) => {
    const database = createDatabase(environment.databaseUrl);
    try { return (await database.pool.query<{ status: string }>('SELECT status FROM static_artifacts WHERE project_id=$1 ORDER BY reveal_index', [projectId])).rows.map((row) => row.status); }
    finally { await database.pool.end(); }
  };

  it('keeps the result and its visuals out of snapshot and history before the choice, then shows the explanation with the fallback note of a refused diagram', async () => {
    const { projectId, sessionId } = await startStudy('Predict fallback');
    diagrams.push(forbiddenDiagram, forbiddenDiagram, forbiddenDiagram);
    scripts.push([predictAction('Prevedi, poi guarda.', { text: REVEAL, artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica' }] })]);
    await say(projectId, sessionId, 'Mettimi alla prova');
    // The generator works in the worker; its verdict is a fact on the server even though the learner cannot see it yet.
    await expect.poll(() => visualStatuses(projectId), { timeout: 60_000 }).toEqual(['fallback']);
    const before = await blockOf(projectId, 'Prevedi, poi guarda.');
    expect(before).toMatchObject({ options: three, question: 'Quanto ritardo vedrà la replica?' });
    expect(before).not.toHaveProperty('reveal');
    expect(before).not.toHaveProperty('choice');
    const hidden = JSON.stringify(await client.getProject(projectId)) + JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(hidden).not.toContain(REVEAL);
    expect(hidden).not.toMatch(/Prosegui con il testo|tracking/);

    const receipt = await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: before.artifactId, choice: 2 });
    expect(receipt).toMatchObject({ choice: 2, version: 1 });
    const after = await blockOf(projectId, 'Prevedi, poi guarda.');
    // Prediction and valid explanation survive; the visual that failed its checks is replaced by its note, never by the refused source.
    expect(after).toMatchObject({ choice: 2, version: 1, reveal: { text: REVEAL, artifacts: [{ status: 'fallback' }] } });
    expect(after.reveal?.artifacts?.[0]?.note).toMatch(/Prosegui con il testo/);
    expect(JSON.stringify(after)).not.toContain('tracking');
    // The text description gives the same content without any graphic.
    expect(after.semanticSummary).toContain('Circa 200 ms');
    expect(after.semanticSummary).toContain(REVEAL);
  }, 150_000);

  it('shows a checked diagram only after the choice and hands the choice to the Tutor as context, never as evidence', async () => {
    const { projectId, sessionId } = await startStudy('Predict diagram');
    scripts.push([predictAction('Prevedi il diagramma.', { text: REVEAL, artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica' }] })]);
    await say(projectId, sessionId, 'Un diagramma nel risultato');
    await expect.poll(() => visualStatuses(projectId), { timeout: 60_000 }).toEqual(['ready']);
    const block = await blockOf(projectId, 'Prevedi il diagramma.');
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain('Il primario invia le scritture alla replica.');

    await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 3 });
    const after = await blockOf(projectId, 'Prevedi il diagramma.');
    expect(after.reveal?.artifacts?.[0]).toMatchObject({ type: 'diagram', status: 'ready', semanticSummary: 'Il primario invia le scritture alla replica.' });
    expect(after.reveal?.artifacts?.[0]?.svg).toContain('<svg');

    const nextRequest = requests.length;
    scripts.push([ask]);
    await say(projectId, sessionId, 'Continuiamo');
    const tutorContext = requests.slice(nextRequest).find((body) => body.includes('"explain"')) ?? '';
    expect(tutorContext).toMatch(/\\"choice\\":3,\\"version\\":1/);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.some((event) => event.type.includes('evidence') || event.type === 'exercise_evaluation_completed')).toBe(false);
  }, 150_000);

  it('opens the interactive chart of the result only after the choice, and versions the values the learner then sets', async () => {
    const { projectId, sessionId } = await startStudy('Predict chart');
    diagrams.push(interactive);
    scripts.push([predictAction('Prevedi, poi muovi lo slider.', { text: REVEAL, chart: { type: 'interactive_chart', goal: 'Mostrare come il ritardo cresce con il carico' } })]);
    await say(projectId, sessionId, 'Un grafico nel risultato');
    await expect.poll(() => visualStatuses(projectId), { timeout: 90_000 }).toEqual(['ready']);
    const block = await blockOf(projectId, 'Prevedi, poi muovi lo slider.');
    const database = createDatabase(environment.databaseUrl);
    let chartId: string;
    try { chartId = (await database.pool.query<{ id: string }>('SELECT id FROM static_artifacts WHERE project_id=$1', [projectId])).rows[0]!.id; }
    finally { await database.pool.end(); }
    // Not even its identifier is in the snapshot, and its values cannot be recorded before the choice.
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(chartId);
    await expect(client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: chartId, values: { carico: 4 } })).rejects.toMatchObject({ status: 404 });

    await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 1 });
    const revealed = (await blockOf(projectId, 'Prevedi, poi muovi lo slider.')).reveal?.artifacts?.[0];
    expect(revealed).toMatchObject({ artifactId: chartId, type: 'interactive_chart', status: 'ready', sampledStates: expect.any(Number) });
    const saved = await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: chartId, values: { carico: 4 } });
    expect(saved.version).toBe(1);
    expect((await blockOf(projectId, 'Prevedi, poi muovi lo slider.')).reveal?.artifacts?.[0]).toMatchObject({ values: { carico: 4 }, version: 1 });

    const next = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-a', newChat: true });
    const again = 'Riprova la previsione.';
    scripts.push([{ name: 'list_artifacts', args: { conceptId: 'node-a' } }], [{ name: 'artifact', args: {
      conceptId: 'node-a', intent: 'Riusare la previsione', presentation: { message: again },
      artifact: { artifactId: block.artifactId, version: block.artifactVersion },
    } }]);
    await say(projectId, next.refs.sessionId!, 'Ripartiamo dal grafico.', 2);
    expect(await blockOf(projectId, again)).not.toHaveProperty('reveal');
    await client.recordArtifactInteraction(projectId, { sessionId: next.refs.sessionId!, commandId: newCommandId(), artifactId: block.artifactId, choice: 2 });
    const chart = (await blockOf(projectId, again)).reveal?.artifacts?.[0];
    expect(chart).toMatchObject({ artifactId: chartId, controls: [expect.objectContaining({ initial: 2 })] });
    expect(chart).not.toHaveProperty('values');
    await client.recordArtifactInteraction(projectId, { commandId: newCommandId(), artifactId: chartId, values: { carico: 1 } });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'node-a', sessionId });
    expect((await blockOf(projectId, 'Prevedi, poi muovi lo slider.')).reveal?.artifacts?.[0]).toMatchObject({ values: { carico: 4 } });
  }, 180_000);

  it('records only a valid first choice: a repeat is idempotent, another choice is a conflict, other interactions and options out of range are refused', async () => {
    const { projectId, sessionId } = await startStudy('Predict choice');
    scripts.push([predictAction('Scegli una volta.', { text: REVEAL })]);
    await say(projectId, sessionId, 'Prevedo');
    const block = await blockOf(projectId, 'Scegli una volta.');
    const unknownId = '00000000-0000-4000-8000-000000000000';
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 4 })).rejects.toMatchObject({ status: 400 });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, step: 1 })).rejects.toMatchObject({ status: 400 });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: unknownId, choice: 1 })).rejects.toMatchObject({ status: 404 });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 6 })).rejects.toThrow(TypeError);
    expect(await blockOf(projectId, 'Scegli una volta.')).not.toHaveProperty('choice');

    const commandId = newCommandId();
    const first = await client.recordArtifactInteraction(projectId, { sessionId, commandId, artifactId: block.artifactId, choice: 2 });
    expect(await client.recordArtifactInteraction(projectId, { sessionId, commandId, artifactId: block.artifactId, choice: 2 })).toEqual(first);
    const again = await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 2 });
    expect(again).toMatchObject({ choice: 2, version: 1 });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 1 })).rejects.toMatchObject({ status: 409 });
    expect(await blockOf(projectId, 'Scegli una volta.')).toMatchObject({ choice: 2, version: 1 });
    // V06: the Tutor message and the first choice are effective study; a replay, a repeated locked choice or a refusal is not.
    expect((await client.getStudyActivity()).lastStudyActivity).toMatchObject({ kind: 'artifact_interaction', projectId, occurredAt: expect.any(String) });
    const activities = (await client.getProjectEventHistory(projectId, undefined, 100)).events
      .flatMap((event) => (event.type === 'study_activity_recorded' ? [event] : [])).sort((left, right) => left.seq - right.seq);
    expect(activities.map((event) => event.data.kind)).toEqual(['tutor_interaction', 'artifact_interaction']);
    expect(activities[1]).toMatchObject({ causedBy: commandId, sessionId, refs: { artifactId: block.artifactId } });
    const database = createDatabase(environment.databaseUrl);
    try {
      expect((await database.pool.query('SELECT count(*)::int AS n FROM artifact_events WHERE artifact_id=$1', [block.artifactId])).rows[0]).toEqual({ n: 1 });
    } finally { await database.pool.end(); }
  }, 120_000);

  it('locks the first of concurrent different choices, whichever arrives first, and never overwrites it', async () => {
    const { projectId, sessionId } = await startStudy('Predict concurrent choices');
    scripts.push([predictAction('Prima prova a prevedere.', { text: REVEAL })]);
    await say(projectId, sessionId, 'Mettimi alla prova sul ritardo');
    const block = await blockOf(projectId, 'Prima prova a prevedere.');
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(REVEAL);

    const commandId = newCommandId();
    const results = await Promise.allSettled([
      client.recordArtifactInteraction(projectId, { sessionId, commandId, artifactId: block.artifactId, choice: 2 }),
      client.recordArtifactInteraction(projectId, { sessionId, commandId, artifactId: block.artifactId, choice: 2 }),
      client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 3 }),
    ]);
    // Either choice may win the race; every accepted request reports that same winner.
    const accepted = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value.choice] : []));
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    const chosen = accepted[0];
    expect([2, 3]).toContain(chosen);
    expect(accepted.every((choice) => choice === chosen)).toBe(true);
    expect(await blockOf(projectId, 'Prima prova a prevedere.')).toMatchObject({ choice: chosen, version: 1, reveal: { text: REVEAL } });
    await expect(client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 1 })).rejects.toMatchObject({ status: 409 });
    expect(await blockOf(projectId, 'Prima prova a prevedere.')).toMatchObject({ choice: chosen, version: 1 });
  }, 120_000);

  it('erases the choice, the result and the visuals with the session and with the project', async () => {
    for (const scope of ['session', 'project'] as const) {
      const { projectId, sessionId } = await startStudy(`Predict erasure ${scope}`);
      diagrams.push(validDiagram);
      const message = `Prevedi prima di cancellare ${scope}.`;
      scripts.push([predictAction(message, { text: `${REVEAL} (${scope})`, artifacts: [{ type: 'diagram', goal: 'Mostrare la copia verso la replica' }] })]);
      await say(projectId, sessionId, 'Da cancellare');
      await expect.poll(() => visualStatuses(projectId), { timeout: 60_000 }).toEqual(['ready']);
      const block = await blockOf(projectId, message);
      await client.recordArtifactInteraction(projectId, { sessionId, commandId: newCommandId(), artifactId: block.artifactId, choice: 2 });
      expect(JSON.stringify(await client.getProject(projectId))).toContain(`${REVEAL} (${scope})`);

      expect(await environment.runCli(['erase', `--${scope}`, scope === 'session' ? sessionId : projectId])).toBe(scope === 'session' ? 'Session erased.' : 'Project erased.');
      const database = createDatabase(environment.databaseUrl);
      try {
        const left = async (sql: string) => (await database.pool.query(sql, [projectId])).rows[0];
        expect(await left('SELECT count(*)::int AS n FROM tutor_blocks WHERE project_id=$1')).toEqual({ n: 0 });
        expect(await left('SELECT count(*)::int AS n FROM artifact_events WHERE project_id=$1')).toEqual({ n: 0 });
        expect(await left('SELECT count(*)::int AS n FROM static_artifacts WHERE project_id=$1')).toEqual({ n: 0 });
        // Neither the command receipts nor the copies of the snapshot in the events keep the choice or the result.
        expect(await left("SELECT count(*)::int AS n FROM commands WHERE project_id=$1 AND (payload::text LIKE '%choice%' OR receipt::text LIKE '%choice%')")).toEqual({ n: 0 });
        expect(await left(`SELECT count(*)::int AS n FROM project_events WHERE project_id=$1 AND data::text LIKE '%${REVEAL.slice(0, 20)}%'`)).toEqual({ n: 0 });
      } finally { await database.pool.end(); }
    }
  }, 240_000);
});

// Acceptance tests of T06: generated diagrams and charts are shown only after the checks.
// They exercise only the public API (commands, project snapshot, events) with a controlled provider.
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readdir, readFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { unassignedSuggestion } from './fixtures/study';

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
    // The Tutor also offers list_artifacts; only the generator offers submit_artifact.
    const offered = (JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? [];
    const generatorTool = offered.find((tool) => tool.function.name === 'submit_artifact');
    if (generatorTool) generatorRequests.push(body);
    const script = generatorTool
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

  it('attaches a checked diagram to the message that asked for it, with its text description', async () => {
    const { projectId, sessionId } = await startStudy('Checked diagram');
    scripts.push([explainWithDiagram('La replica riceve le scritture dal primario.')]);
    await say(projectId, sessionId, 'Mostrami come arrivano le scritture');

    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain(validDiagram.semanticSummary);
    const visible = JSON.stringify((await client.getProject(projectId)).conversation);
    // The message is there, and the accepted diagram reaches the learner with the description for screen readers.
    expect(visible).toContain('La replica riceve le scritture dal primario.');
    expect(visible).toContain(validDiagram.semanticSummary);
    expect(visible).toContain('primario[Primario] --> replica[Replica]');
    expect(generatorRequests).toHaveLength(1);
    const measurements = environment.logs.split('\n').filter((line) => line.startsWith('{') && line.includes('"event":"artifact_checked"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(measurements).toContainEqual(expect.objectContaining({ type: 'diagram', bytes: Buffer.byteLength(validDiagram.source), states: 2, nodes: 2, edges: 1, parseMs: expect.any(Number), renderMs: expect.any(Number), validationMs: expect.any(Number), generationMs: expect.any(Number), totalMs: expect.any(Number), attempt: 1, tokens: expect.any(Object), outcome: 'accepted', rule: 'accepted', fallback: false }));
  }, 120_000);

  it('never shows a diagram with a link: after three attempts the learner gets the text alone', async () => {
    const { projectId, sessionId } = await startStudy('Rejected diagram');
    const firstGeneratorRequest = generatorRequests.length;
    // The generator keeps producing a diagram with a `click` link: every attempt must be rejected.
    diagrams.push(forbiddenDiagram, forbiddenDiagram, forbiddenDiagram, forbiddenDiagram);
    scripts.push([explainWithDiagram('Ecco il percorso delle scritture.')]);
    await say(projectId, sessionId, 'Fammi vedere un diagramma');

    // The artifact falls back once the third attempt is refused: its job is over, so no fourth attempt can follow.
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain('"status":"fallback"');
    expect(generatorRequests.length - firstGeneratorRequest).toBe(3);
    diagrams.length = 0;

    const snapshot = JSON.stringify(await client.getProject(projectId));
    const history = JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(snapshot).toContain('Ecco il percorso delle scritture.');
    const measurements = environment.logs.split('\n').filter((line) => line.startsWith('{') && line.includes('"event":"artifact_checked"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(measurements).toContainEqual(expect.objectContaining({ type: 'diagram', attempt: 3, outcome: 'refused', fallback: true, rule: expect.stringContaining('click') }));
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
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain(chart.semanticSummary);
    const published = JSON.stringify((await client.getProject(projectId)).conversation);
    expect(published).toContain('<svg');
    expect(published).toContain('Controllato che funzioni, non che sia corretto');
  }, 120_000);
  it('accepts every explicitly supported diagram type through the real worker', async () => {
    const { projectId, sessionId } = await startStudy('Diagram types');
    // One message asks for one diagram of each type; every generator answer is a valid diagram, whichever artifact it lands on.
    const kinds = [
      ['sequence', 'sequenceDiagram\n A->>B: Richiesta\n B-->>A: Risposta'],
      ['state', 'stateDiagram-v2\n [*] --> Aperta\n Aperta --> Chiusa: fine'],
      ['class', 'classDiagram\n Animale <|-- Cane'],
      ['ER', 'erDiagram\n LEARNER ||--o{ PROJECT : possiede'],
    ] as const;
    const summaries = kinds.map(([kind]) => `Descrizione del diagramma ${kind}.`);
    diagrams.push(...kinds.map(([, source], index) => ({ type: 'diagram', source, semanticSummary: summaries[index] })));
    scripts.push([{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Un diagramma per tipo.', artifacts: kinds.map(([kind]) => ({ type: 'diagram', goal: `Mostrare un diagramma ${kind}` })) } } }]);
    const previous = generatorRequests.length;
    await say(projectId, sessionId, 'Mostra');
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []).filter((artifact) => artifact.status === 'ready').length, { timeout: 120_000 }).toBe(kinds.length);
    const published = JSON.stringify((await client.getProject(projectId)).conversation);
    for (const summary of summaries) expect(published).toContain(summary);
    expect(generatorRequests.length - previous).toBe(kinds.length);
  }, 180_000);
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
      await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain(validDiagram.semanticSummary);
      expect(generatorRequests.length - first).toBe(2);
      const next = await startStudy('Worker survived isolated timeout');
      scripts.push([explainWithDiagram('Il lavoro successivo si conclude.')]);
      await say(next.projectId, next.sessionId, 'Mostra ancora');
      await expect.poll(async () => JSON.stringify((await client.getProject(next.projectId)).conversation), { timeout: 120_000 }).toContain(validDiagram.semanticSummary);
    } finally {
      if (stoppedPid) { try { process.kill(stoppedPid, 'SIGKILL'); } catch { /* Already forcibly terminated by its parent. */ } }
    }
  }, 240_000);
  it('refuses diagrams exceeding each configured limit: nodes, edges, messages, labels and width', async () => {
    const { projectId, sessionId } = await startStudy('Diagram resource limits');
    // One message asks for one diagram per limit; each over-limit source is offered three times, so every source reaches the
    // checks whichever artifact draws it, and any source that slipped through would leave a ready artifact with its description.
    const limits = [
      ['nodes', `flowchart TD\n${Array.from({ length: 41 }, (_, index) => ` N${index}[Nodo ${index}]`).join('\n')}`],
      ['edges', `flowchart TD\n${Array.from({ length: 61 }, () => ' A-->B').join('\n')}`],
      ['messages', `sequenceDiagram\n${Array.from({ length: 31 }, () => ' A->>B: messaggio').join('\n')}`],
      ['labels', `flowchart TD\n A[${'x'.repeat(81)}]-->B`],
      ['width', `sequenceDiagram\n${Array.from({ length: 20 }, (_, index) => ` participant N${index} as ${'Etichetta'.repeat(8)}`).join('\n')}\n N0->>N19: messaggio`],
    ] as const;
    const first = generatorRequests.length;
    for (const [limit, source] of limits) {
      const refused = { type: 'diagram', source, semanticSummary: `Questo artefatto eccede il limite ${limit}.` };
      diagrams.push(refused, refused, refused);
    }
    scripts.push([{ name: 'explain', args: { conceptId: 'node-a', intent: 'Explain', presentation: { message: 'Rimane la spiegazione testuale.', artifacts: limits.map(([limit]) => ({ type: 'diagram', goal: `Mostrare un diagramma oltre il limite ${limit}` })) } } }]);
    await say(projectId, sessionId, 'Mostra');
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []).filter((artifact) => artifact.status === 'fallback').length, { timeout: 120_000 }).toBe(limits.length);
    expect(generatorRequests.length - first).toBe(3 * limits.length);
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain('eccede il limite');
  }, 180_000);

  it('erases checked artifact copies and their pending jobs with their session', async () => {
    const { projectId, sessionId } = await startStudy('Erase artifact');
    const semanticSummary = 'Descrizione privata da cancellare T06.';
    diagrams.push({ ...validDiagram, semanticSummary });
    scripts.push([explainWithDiagram('Messaggio privato con diagramma.')]);
    await say(projectId, sessionId, 'Mostra');
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain(semanticSummary);
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const snapshot = JSON.stringify(await client.getProject(projectId));
    const history = JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100));
    expect(snapshot).not.toContain(semanticSummary);
    expect(history).not.toContain(semanticSummary);
    expect(history).not.toContain('Messaggio privato con diagramma.');
  }, 120_000);
  it('checks every admitted chart mark and transformation in the real worker, including compiler functions', async () => {
    const { projectId, sessionId } = await startStudy('Chart capabilities');
    const data = { values: [2, 3, 3, 3, 4, 30, 2, 3, 4].map((y, index) => ({ x: index + 1, y, d: `2026-${String(index + 1).padStart(2, '0')}-01`, group: index < 6 ? 'A' : 'B' })) };
    const encoding = { x: { field: 'x', type: 'quantitative' }, y: { field: 'y', type: 'quantitative' } };
    const transforms = [
      { calculate: 'pow(datum.x,2)', as: 'z' }, { filter: 'datum.x>1' }, { aggregate: [{ op: 'mean', field: 'y', as: 'y' }], groupby: ['x'] },
      { bin: { maxbins: 10 }, field: 'x', as: 'binX' }, { timeUnit: 'yearmonth', field: 'd', as: 'month' }, { fold: ['x', 'y'] },
      { joinaggregate: [{ op: 'sum', field: 'y', as: 'total' }] }, { window: [{ op: 'rank', as: 'rank' }], sort: [{ field: 'x' }] },
      { stack: 'y', groupby: ['x'], as: ['low', 'high'] }, { density: 'y', steps: 20, as: ['x', 'y'] }, { regression: 'y', on: 'x' },
      { loess: 'y', on: 'x', bandwidth: 1 }, { quantile: 'y', step: 0.1, as: ['x', 'y'] }, { impute: 'y', key: 'x', value: 0 }, { extent: 'y', param: 'rangeY' },
    ];
    const marks = ['arc', 'area', 'bar', 'boxplot', 'circle', 'errorband', 'errorbar', 'line', 'point', 'rect', 'rule', 'square', 'text', 'tick', 'trail'];
    const specifications = [
      ...transforms.map((transform) => ({ data, mark: 'point', encoding, transform: [transform] })),
      ...marks.map((mark) => mark === 'arc' ? { data, mark, encoding: { theta: { field: 'y', type: 'quantitative' } } } : mark === 'text' ? { data, mark, encoding: { ...encoding, text: { field: 'group' } } } : ['boxplot', 'errorband', 'errorbar'].includes(mark) ? { data, mark: mark === 'boxplot' ? mark : { type: mark, extent: 'stdev' }, encoding: { x: { field: 'group', type: 'nominal' }, y: encoding.y } } : { data, mark, encoding }),
      { data, mark: 'point', encoding: { x: { field: 'd', type: 'temporal', timeUnit: 'yearmonth' }, y: encoding.y } },
    ];
    const first = generatorRequests.length;
    const summaries = specifications.map((_spec, index) => `Capacità controllata ${index}.`);
    diagrams.push(...specifications.map((spec, index) => ({ type: 'chart', source: JSON.stringify(spec), semanticSummary: summaries[index] })));
    scripts.push([{ name: 'explain', args: { conceptId: 'node-a', intent: 'Compare capabilities', presentation: { message: 'Le capacità ammesse.', artifacts: specifications.map((_spec, index) => ({ type: 'chart', goal: `Esempio ${index}` })) } } }]);
    await say(projectId, sessionId, 'Mostra tutte le capacità');
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []).filter((artifact) => artifact.status === 'ready').length, { timeout: 120_000 }).toBe(specifications.length);
    const published = JSON.stringify((await client.getProject(projectId)).conversation);
    for (const summary of summaries) expect(published).toContain(summary);
    expect(generatorRequests.length - first).toBe(specifications.length);
  }, 120_000);
  it('recovers artifact requests from durable Tutor output exactly once across restarts', async () => {
    const { projectId, sessionId } = await startStudy('Recover artifact request');
    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Mostra dopo il riavvio' };
    const privateGoal = 'PRIVATE_RECOVERY_ARTIFACT_GOAL';
    const action = explainWithDiagram('Spiegazione recuperata con diagramma.', privateGoal);
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const firstGenerator = generatorRequests.length;
    const firstTutor = requests.length - generatorRequests.length;
    pausedTutor = { requested: () => requested.resolve(), release: release.promise };
    scripts.push([action]);
    diagrams.push(validDiagram);
    const database = createDatabase(environment.databaseUrl);
    const lock = await database.pool.connect();
    try {
      const receipt = await client.sendTutorMessage(projectId, command);
      await requested.promise;
      await lock.query('BEGIN');
      await lock.query('SELECT 1 FROM projects WHERE id=$1 FOR UPDATE', [projectId]);
      release.resolve();
      await expect.poll(async () => (await database.pool.query('SELECT raw_output FROM provider_attempts WHERE tutor_turn_id=$1', [receipt.refs.turnId])).rows[0]?.raw_output)
        .toEqual({ action: action.name, args: action.args, studySuggestion: unassignedSuggestion, libraryGrants: [] });
      await environment.killWeb();
      await lock.query('COMMIT');
      await environment.restart();
      connect();
      expect(await client.sendTutorMessage(projectId, command)).toEqual(receipt);
      await expect.poll(async () => (await client.getProject(projectId)).conversation?.status).toBe('idle');
      const artifacts = (await client.getProject(projectId)).conversation?.entries.flatMap((entry) => entry.artifacts ?? []) ?? [];
      expect(artifacts).toHaveLength(1);
      await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).conversation), { timeout: 120_000 }).toContain(validDiagram.semanticSummary);
      expect(generatorRequests.length - firstGenerator).toBe(1);
      expect(requests.length - generatorRequests.length - firstTutor).toBe(1);
      await environment.restart();
      connect();
      expect(await client.sendTutorMessage(projectId, command)).toEqual(receipt);
      const recovered = (await client.getProject(projectId)).conversation;
      expect(JSON.stringify(recovered)).not.toContain(privateGoal);
      expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).not.toContain(privateGoal);
      expect(recovered?.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.text)).toEqual(['Spiegazione recuperata con diagramma.']);
      expect(recovered?.entries.flatMap((entry) => entry.artifacts ?? []).map((artifact) => artifact.artifactId)).toEqual([artifacts[0]!.artifactId]);
      expect(generatorRequests.length - firstGenerator).toBe(1);
      expect(requests.length - generatorRequests.length - firstTutor).toBe(1);
    } finally {
      release.resolve();
      pausedTutor = undefined;
      await lock.query('ROLLBACK');
      lock.release();
      await database.pool.end();
    }
  }, 120_000);
});

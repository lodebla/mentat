// T24: acceptance via API pubbliche e CLI con Postgres e worker reali e provider controllato (nessun endpoint reale).
// API ipotizzate (non esistono ancora; adattare senza indebolire i comportamenti verificati):
// - suite dei generatori con scenari: roadmap_generator ['small_roadmap'], exercise_generator ['target_pool'],
//   artifact_generator ['pele_diagram', 'slider_chart_fixed_domain', 'semantic_summary']; continuity_summary
//   ['continuity_streaming'] (solo streaming e retry, nessuno scenario semantico);
// - la richiesta di uno scenario artefatto contiene nel messaggio utente il tipo chiesto (`"type":"diagram"` o `"type":"interactive_chart"`);
// - un output che non supera il validatore del prodotto è un'esecuzione `failed` dello scenario (non eliminatoria → ruolo 'limited');
// - `environment.restart({ artifactChecker: 'unavailable' })` (estensione dell'harness) avvia worker senza il processo di controllo
//   di Vega/Pele: la verifica del generatore di artefatti termina `configuration_error` con `blockedReason`;
// - `mentat models status --id <verificationId>` (esiste) stampa lo stesso snapshot dell'API.
import { once } from 'node:events';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Role = 'roadmap_generator' | 'exercise_generator' | 'artifact_generator' | 'continuity_summary' | 'solver';
type Scenario = { scenarioId: string; eliminatory: boolean; passedRuns: number; failedRuns: number; unevaluableRuns: number };
type Verification = {
  verificationId: string; role: string; modelConfigId: string; status: string;
  classification: 'suitable' | 'limited' | 'unsuitable' | null; blockedReason: string | null; failedScenarios: string[];
  scenarios: Scenario[]; outcome: { streaming: string; sdkRetriesDisabled: string } | null; attempts: { modelConfigId: string }[];
};
type Receipt = { verificationId: string; role: string; modelConfigId: string; declaredConsumption: { scenarios: number; runsPerScenario: number; maxInvocations: number } };
type ProviderRequest = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const VERIFICATION_STATES = ['queued', 'running', 'passed', 'limited', 'unsuitable', 'failed', 'rejected', 'configuration_error', 'uncertain', 'quota_exhausted'];
const ARTIFACT_SCENARIOS = ['pele_diagram', 'slider_chart_fixed_domain', 'semantic_summary'];
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
let artifactFailuresLeft = 0;
const requests: { model: string; authorization: string | undefined }[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** Streams the tool call; `pieces` splits its arguments over several deltas (the continuity role checks streaming). */
function streamCall(response: ServerResponse, model: string, name: string, args: unknown, pieces = 1): void {
  const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 't24', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  const serialized = JSON.stringify(args);
  const size = Math.ceil(serialized.length / pieces);
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  for (let start = 0, index = 0; start < serialized.length; start += size, index += 1) {
    const part = serialized.slice(start, start + size);
    response.write(chunk({ tool_calls: [{ index: 0, ...(index === 0 ? { id: 'call-1', type: 'function', function: { name, arguments: part } } : { function: { arguments: part } }) }] }, null));
  }
  response.write(chunk({}, 'tool_calls'));
  response.end('data: [DONE]\n\n');
}

const diagram = (valid: boolean) => ({
  type: 'diagram',
  source: valid ? 'flowchart LR\n  primario[Primario] --> replica[Replica]' : 'flowchart LR\n  primario[Primario] --> replica[Replica]\n  click primario "https://example.test"',
  semanticSummary: 'Il primario invia le scritture alla replica.',
});
// Formally a chart with a slider; without the fixed domain every slider value draws the same marks.
const chart = (valid: boolean) => ({
  type: 'interactive_chart',
  source: JSON.stringify({
    params: [{ name: 'carico', value: 2, bind: { input: 'range', min: 1, max: 5, step: 1 } }],
    data: { values: [{ x: 1 }, { x: 2 }, { x: 3 }, { x: 4 }] },
    transform: [{ calculate: 'datum.x * carico', as: 'ritardo' }],
    mark: 'line',
    encoding: { x: { field: 'x', type: 'quantitative' }, y: { field: 'ritardo', type: 'quantitative', ...(valid ? { scale: { domain: [0, 20] } } : {}) } },
  }),
  semanticSummary: 'Il ritardo cresce con il carico.',
});

function handle(request: IncomingMessage, response: ServerResponse, body: string): void {
  const input = JSON.parse(body) as ProviderRequest;
  requests.push({ model: input.model, authorization: request.headers.authorization });
  const tool = input.tools[0]?.function.name ?? '';
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  const preparation = (() => { try { return JSON.parse(text) as { itemId?: string; targetId?: string; draft?: object }; } catch { return {}; } })();
  if (input.model === 'generator-quota') {
    response.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }));
  } else if (input.model === 'generator-plain') {
    // No tool call at all: the mandatory call is missing (eliminatory).
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 't24', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { content: 'Ecco un esercizio.' }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"t24","object":"chat.completion.chunk","created":1,"model":"t24","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
    response.end('data: [DONE]\n\n');
  } else if (input.model === 'roadmap-ok') {
    // The confirmed performances are echoed from the request, as the product's check requires (the project's or the scenario's);
    // three targets for the concept, so the roadmap has no warning and the product accepts it at the first attempt.
    const data = (() => { try { return JSON.parse(text.replace(/^<dati_non_attendibili>|<\/dati_non_attendibili>$/g, '')) as { context?: { performances?: { id: string; statement: string }[] } }; } catch { return {}; } })();
    const confirmed = data.context?.performances ?? [{ id: performanceId, statement: 'Scrivere query' }];
    streamCall(response, input.model, tool, {
      version: '1',
      concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: ['t1', 't2', 't3'].map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare una join (${id})`, requiredLevel: 2 })),
      performances: confirmed.map(({ id, statement }) => ({ id, description: statement, conceptIds: ['joins'] })),
    });
  } else if (input.model === 'generator-ok' && tool === 'submit_exercise_draft') {
    streamCall(response, input.model, tool, { item: {
      itemId: preparation.itemId ?? 't24-item', knowledgeTarget: preparation.targetId ?? 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
      spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
    } });
  } else if (input.model === 'generator-ok' && tool === 'submit_exercise_decision') {
    streamCall(response, input.model, tool, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
  } else if (input.model === 'solver') {
    streamCall(response, input.model, tool, { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
  } else if (input.model === 'artifact-ok' || input.model === 'artifact-bad') {
    if (input.model === 'artifact-ok' && artifactFailuresLeft > 0) {
      // A provider failure: an unevaluable run, repeated and never counted.
      artifactFailuresLeft -= 1;
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'provider failed' } }));
      return;
    }
    const valid = input.model === 'artifact-ok';
    streamCall(response, input.model, tool, text.includes('"type":"interactive_chart"') ? chart(valid) : diagram(valid));
  } else if (input.model === 'summary-any') {
    // Any summary passes: no semantic threshold exists to judge it.
    streamCall(response, input.model, tool, { summary: 'zzz testo qualsiasi senza rapporto con la sessione' }, 4);
  } else {
    response.writeHead(400).end('Unexpected model.');
  }
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => handle(request, response, body));
});

async function configure(role: Role, model: string): Promise<string> {
  const receipt = await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  return receipt.modelConfigId;
}

async function finished(verificationId: string): Promise<Verification> {
  await expect.poll(async () => (await client.getModelVerification(verificationId)).status, { timeout: 180_000 }).not.toMatch(/^(queued|running)$/);
  return await client.getModelVerification(verificationId) as unknown as Verification;
}

async function cliStatus(verificationId: string): Promise<Verification> {
  return JSON.parse(await environment.runCli(['models', 'status', '--id', verificationId])) as Verification;
}

const configurationOf = async (role: Role) => (await client.listModelConfigurations()).find((entry) => entry.role === role)!;

describe('T24 acceptance: verifica esplicita dei generatori e del riassunto di continuità con i validatori del prodotto', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const providerUrl = `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't24-admin@example.test', password: 'a-long-t24-password', birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('parte solo su lancio esplicito, conta superati solo gli output validati, tre esecuzioni valutabili e rifiuti che non giudicano il modello', async () => {
    const roadmapConfig = await configure('roadmap_generator', 'roadmap-ok');
    const exerciseConfig = await configure('exercise_generator', 'generator-ok');
    await configure('solver', 'solver');
    await configure('artifact_generator', 'artifact-bad');
    const summaryConfig = await configure('continuity_summary', 'summary-any');

    // Nothing runs on its own.
    await delay(3_000);
    expect(requests).toEqual([]);
    expect(await configurationOf('artifact_generator')).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true });

    // Structured but invalid outputs are failures, never passed scenarios.
    const badReceipt = await client.verifyModel({ role: 'artifact_generator', approved: true }) as unknown as Receipt;
    expect(badReceipt.declaredConsumption).toMatchObject({ scenarios: ARTIFACT_SCENARIOS.length, runsPerScenario: 3 });
    const bad = await finished(badReceipt.verificationId);
    expect(bad.scenarios.map(({ scenarioId }) => scenarioId).sort()).toEqual([...ARTIFACT_SCENARIOS].sort());
    for (const scenarioId of ['pele_diagram', 'slider_chart_fixed_domain']) {
      expect(bad.scenarios.find((scenario) => scenario.scenarioId === scenarioId)).toMatchObject({ passedRuns: 0, failedRuns: 3, eliminatory: false });
    }
    expect(bad.failedScenarios).toEqual(expect.arrayContaining(['pele_diagram', 'slider_chart_fixed_domain']));
    expect(bad.classification).toBe('limited');

    // Valid outputs pass the same validators; a provider failure is unevaluable, repeated and not counted.
    const goodConfig = await configure('artifact_generator', 'artifact-ok');
    expect(await configurationOf('artifact_generator')).toMatchObject({ modelConfigId: goodConfig, reverificationRequired: true });
    artifactFailuresLeft = 1;
    const good = await finished((await client.verifyModel({ role: 'artifact_generator', approved: true })).verificationId);
    for (const scenario of good.scenarios) {
      expect(scenario.passedRuns + scenario.failedRuns).toBe(3);
      expect(scenario.passedRuns).toBe(3);
    }
    expect(good.scenarios.reduce((sum, scenario) => sum + scenario.unevaluableRuns, 0)).toBe(1);
    expect(good.classification).toBe('suitable');
    expect(VERIFICATION_STATES).toContain(good.status);
    expect(await configurationOf('artifact_generator')).toMatchObject({ verificationStatus: 'verified', reverificationRequired: false, failedScenarios: [] });

    // `mentat models verify <role>`: one role, on explicit launch.
    const roadmapReceipt = JSON.parse(await environment.runCli(['models', 'verify', 'roadmap_generator'])) as Receipt;
    expect(roadmapReceipt).toMatchObject({ role: 'roadmap_generator', modelConfigId: roadmapConfig });
    const roadmap = await finished(roadmapReceipt.verificationId);
    expect(roadmap.scenarios).toEqual([expect.objectContaining({ scenarioId: 'small_roadmap', passedRuns: 3, failedRuns: 0 })]);

    // Without a role: every active configuration, each with its own separate result.
    const all = JSON.parse(await environment.runCli(['models', 'verify'])) as Receipt[];
    const active = await client.listModelConfigurations();
    expect(all.map(({ modelConfigId }) => modelConfigId).sort()).toEqual(active.map(({ modelConfigId }) => modelConfigId).sort());
    expect(new Set(all.map(({ verificationId }) => verificationId)).size).toBe(all.length);
    const results = await Promise.all(all.map(({ verificationId }) => finished(verificationId)));
    for (const [index, result] of results.entries()) expect(result.modelConfigId).toBe(all[index]!.modelConfigId);
    expect(results.find((result) => result.role === 'exercise_generator')).toMatchObject({
      modelConfigId: exerciseConfig, classification: 'suitable', scenarios: [expect.objectContaining({ scenarioId: 'target_pool', passedRuns: 3 })],
    });

    // Continuity: streaming and retries only, no gold set and no semantic threshold.
    const summary = results.find((result) => result.role === 'continuity_summary')!;
    expect(summary).toMatchObject({ modelConfigId: summaryConfig, classification: 'suitable', outcome: { streaming: 'passed', sdkRetriesDisabled: 'passed' } });
    expect(summary.scenarios.map(({ scenarioId }) => scenarioId)).toEqual(['continuity_streaming']);

    // A quota refusal concludes nothing about the model.
    await configure('exercise_generator', 'generator-quota');
    const quota = await finished((await client.verifyModel({ role: 'exercise_generator', approved: true })).verificationId);
    expect(quota).toMatchObject({ status: 'quota_exhausted', classification: null });
    expect((await configurationOf('exercise_generator')).verificationStatus).toBe('experimental');
    await configure('exercise_generator', 'generator-ok');
  }, 900_000);

  it('rende gli esiti fatti consultabili da API autorizzata e CLI; non adatto o controllo indisponibile disabilitano solo le loro funzioni', async () => {
    await configure('roadmap_generator', 'roadmap-ok');
    await configure('solver', 'solver');
    await configure('artifact_generator', 'artifact-ok');

    // Unsuitable exercise generator: eliminatory, only the exercise functions stop.
    const plainConfig = await configure('exercise_generator', 'generator-plain');
    const plain = await finished((await client.verifyModel({ role: 'exercise_generator', approved: true })).verificationId);
    expect(plain).toMatchObject({ modelConfigId: plainConfig, classification: 'unsuitable', blockedReason: expect.any(String) });
    expect(plain.scenarios.some((scenario) => scenario.eliminatory)).toBe(true);
    expect(await configurationOf('exercise_generator')).toMatchObject({ verificationStatus: 'unsuitable', blockedReason: expect.any(String) });
    const generatorCalls = () => requests.filter(({ model }) => model.startsWith('generator-')).length;
    const generatorCallsBefore = generatorCalls();

    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Generatore non adatto', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => JSON.stringify((await client.getProject(projectId)).exercisePreparations ?? []), { timeout: 60_000 }).toMatch(/non è adatto/);
    // No automatic switch to another model, and the plain model is not called by product work.
    expect(generatorCalls()).toBe(generatorCallsBefore);

    // Results are facts: the CLI and the authorized API read the same snapshot, also after a restart.
    const cliView = await cliStatus(plain.verificationId);
    expect(cliView).toMatchObject({ verificationId: plain.verificationId, classification: 'unsuitable', modelConfigId: plainConfig });
    expect(cliView.scenarios).toEqual(plain.scenarios);
    expect((await fetch(`${environment.baseUrl}/api/models/verify/${plain.verificationId}`)).status).toBe(401);
    const learner = await client.createAccount({ email: 't24-learner@example.test', password: 'a-long-t24-learner-password', birthYear: 1990 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: learner.email, password: 'a-long-t24-learner-password' }) });
    const learnerCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect((await fetch(`${environment.baseUrl}/api/models/verify/${plain.verificationId}`, { headers: { cookie: learnerCookie } })).status).toBe(403);
    // A learner cannot launch the suite, so no learner credential is ever used for it.
    const launched = await fetch(`${environment.baseUrl}/api/models/verify`, { method: 'POST', headers: { cookie: learnerCookie, 'content-type': 'application/json' }, body: JSON.stringify({ role: 'roadmap_generator', approved: true }) });
    expect(launched.status).toBe(403);

    // The check process is unavailable: only the artifact functions are disabled.
    await environment.restart({ artifactChecker: 'unavailable' });
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 't24-admin@example.test', password: 'a-long-t24-password' });
    expect((await client.getModelVerification(plain.verificationId) as unknown as Verification).classification).toBe('unsuitable');
    const artifacts = await finished((await client.verifyModel({ role: 'artifact_generator', approved: true })).verificationId);
    expect(artifacts).toMatchObject({ status: 'configuration_error', classification: null, blockedReason: expect.any(String) });
    const roadmap = await finished((await client.verifyModel({ role: 'roadmap_generator', approved: true })).verificationId);
    expect(roadmap.classification).toBe('suitable');

    // Every verification invocation went to the instance endpoint configured by the administrator, without any real key: a keyless
    // local endpoint only ever receives the fixed placeholder the SDK requires.
    expect(requests.every(({ authorization }) => authorization === undefined || authorization === 'Bearer mentat-local-endpoint')).toBe(true);
    for (const verification of [plain, artifacts, roadmap]) {
      expect(verification.attempts.every((attempt) => attempt.modelConfigId === verification.modelConfigId)).toBe(true);
    }
  }, 900_000);
});

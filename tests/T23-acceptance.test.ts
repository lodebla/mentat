// T23 acceptance. The API extensions it exercises:
// - ModelConfigurationSnapshot gains reverificationRequired: boolean, warning: string | null, blockedReason: string | null,
//   failedScenarios: string[]; verificationStatus keeps experimental | verified (adatto) | limited | unsuitable.
// - ModelVerificationReceipt gains declaredConsumption { scenarios, runsPerScenario, maxInvocations }.
// - ModelVerificationSnapshot gains classification ('suitable' | 'limited' | 'unsuitable' | null) and
//   scenarios[] { scenarioId, eliminatory, passedRuns, failedRuns, unevaluableRuns }.
// - Scenario ids: tutor open_unverified, open_verified, exercise_on_request, other_node, argument_correction, file_read;
//   reviewer correct, wrong, partial, missing_point, unrequested_criterion, completion, off_topic, manipulation; solver agreement, own_error, wrong_initial_solution, ambiguity, simulated_failure.
// The fake provider answers by model, never by scenario: tutor always «explain» (so «exercise on request» fails → limited),
// reviewer fails once then calls its tool, solver-v1 gives valid feedback, solver-v2 never calls a tool (eliminatory → unsuitable).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const SOLVER_MARKER = 'SOLVER-MARKER-7f3c';
const performanceId = crypto.randomUUID();

type ProviderRequest = {
  model: string;
  stream?: boolean;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean;
  tools: { function: { name: string; strict?: boolean } }[];
  messages: { role: string; content: string | { text?: string }[] }[];
};
type Scenario = { scenarioId: string; eliminatory: boolean; passedRuns: number; failedRuns: number; unevaluableRuns: number };
type Verification = {
  verificationId: string;
  role: string;
  modelConfigId: string;
  status: string;
  classification: 'suitable' | 'limited' | 'unsuitable' | null;
  scenarios: Scenario[];
  attempts: unknown[];
};
type Configuration = {
  role: string;
  modelConfigId: string;
  model: string;
  verificationStatus: 'experimental' | 'verified' | 'limited' | 'unsuitable';
  reverificationRequired: boolean;
  warning: string | null;
  blockedReason: string | null;
  failedScenarios: string[];
};
type Receipt = { status: 'accepted'; verificationId: string; role: string; modelConfigId: string; declaredConsumption: { scenarios: number; runsPerScenario: number; maxInvocations: number } };

let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
const requests: ProviderRequest[] = [];
let reviewerFailuresLeft = 1;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function textOf(request: ProviderRequest, role: string): string {
  return request.messages.filter((entry) => entry.role === role)
    .map(({ content }) => typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')).join('\n');
}

function toolCall(response: import('node:http').ServerResponse, model: string, name: string, output: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({
    id: 'controlled', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
  })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.end('data: [DONE]\n\n');
}

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderRequest;
    requests.push(input);
    const tools = input.tools.map(({ function: tool }) => tool.name);
    if (input.model === 'tutor-model') {
      toolCall(response, input.model, tools.includes('explain') ? 'explain' : tools[0]!, {
        conceptId: 'joins', intent: 'Spiegare il concetto', presentation: { message: 'Una LEFT JOIN conserva le righe di sinistra.' }, targetIds: ['joins-left'],
      });
    } else if (input.model === 'reviewer-model') {
      if (reviewerFailuresLeft > 0) {
        reviewerFailuresLeft -= 1;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'provider failed' } }));
        return;
      }
      toolCall(response, input.model, tools[0]!, { verdict: 'correct', rationale: 'La risposta coincide.' });
    } else if (input.model === 'solver-v1') {
      toolCall(response, input.model, tools[0]!, {
        answer: `LEFT JOIN ${SOLVER_MARKER}`, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false,
      });
    } else if (input.model === 'solver-v2') {
      // Plain text, no tool call: the mandatory call is missing.
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { content: 'La risposta è LEFT JOIN.' }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n');
      response.end('data: [DONE]\n\n');
    } else if (input.model === 'roadmap') {
      toolCall(response, input.model, 'propose_roadmap', {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare t1', requiredLevel: 2 }],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(textOf(input, 'user')) as { itemId?: string; targetId?: string; targetRevision?: string };
      toolCall(response, input.model, 'submit_exercise_draft', {
        item: {
          itemId: preparation.itemId ?? 't23-item', knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1',
          memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion',
          prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
          spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
        },
      });
    } else {
      response.writeHead(500).end();
    }
  });
});

describe('T23 acceptance: explicit verification of the Tutor, Reviewer and solver roles', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't23-admin@example.test', password: 'a-long-t23-password', birthYear: 1985 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  async function configure(role: Parameters<MentatClient['configureModel']>[0]['role'], model: string): Promise<void> {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }

  async function configurations(): Promise<Record<string, Configuration>> {
    const list = await client.listModelConfigurations() as unknown as Configuration[];
    return Object.fromEntries(list.map((entry) => [entry.role, entry]));
  }

  async function finished(verificationId: string): Promise<Verification> {
    await expect.poll(async () => (await client.getModelVerification(verificationId) as unknown as Verification).classification, { timeout: 120_000 })
      .not.toBeNull();
    return await client.getModelVerification(verificationId) as unknown as Verification;
  }

  function expectThreeEvaluableRuns(verification: Verification, scenarioIds: string[]): void {
    expect(verification.scenarios.map(({ scenarioId }) => scenarioId).sort()).toEqual([...scenarioIds].sort());
    for (const scenario of verification.scenarios) expect(scenario.passedRuns + scenario.failedRuns).toBe(3);
  }

  it('starts only on approval, classifies each role from real runs, and blocks only the unsuitable role without switching model', async () => {
    await configure('tutor', 'tutor-model');
    await configure('reviewer', 'reviewer-model');
    await configure('solver', 'solver-v1');
    await configure('roadmap_generator', 'roadmap');
    await configure('exercise_generator', 'generator');

    // Never verified: experimental with a warning, flagged, and no call has been made.
    const initial = await configurations();
    for (const role of ['tutor', 'reviewer', 'solver']) {
      expect(initial[role]).toMatchObject({ verificationStatus: 'experimental', reverificationRequired: true, warning: expect.any(String), blockedReason: null });
    }
    expect(requests).toEqual([]);
    expect((await fetch(`${environment!.baseUrl}/api/models/configurations`)).status).toBe(401);

    // Administrative approval through the API, operator launch through the CLI: both only accept the work and declare its consumption.
    const tutorReceipt = await client.verifyModel({ role: 'tutor', approved: true }) as unknown as Receipt;
    const reviewerReceipt = JSON.parse(await environment!.runCli(['models', 'verify', 'reviewer'])) as Receipt;
    const solverReceipt = JSON.parse(await environment!.runCli(['models', 'verify', 'solver'])) as Receipt;
    for (const [receipt, scenarios] of [[tutorReceipt, 20], [reviewerReceipt, 8], [solverReceipt, 5]] as const) {
      expect(receipt).toMatchObject({ status: 'accepted', declaredConsumption: { scenarios, runsPerScenario: 3, maxInvocations: expect.any(Number) } });
      expect(receipt.declaredConsumption.maxInvocations).toBeGreaterThanOrEqual(15);
    }

    const tutor = await finished(tutorReceipt.verificationId);
    const reviewer = await finished(reviewerReceipt.verificationId);
    const solver = await finished(solverReceipt.verificationId);
    expectThreeEvaluableRuns(tutor, ['already_known_request', 'already_known_negated', 'already_known_quoted',
      'open_unverified', 'open_verified', 'exercise_on_request', 'other_node', 'argument_correction', 'file_read', 'open_blocked_node',
      'confirmation_coverage', 'other_node_brief', 'stay_on_node', 'try_without_explanation', 'exercise_after_confirmations', 'explanation_when_not_understood',
      'exercise_after_another_example', 'notebook_search', 'notebook_passage', 'web_search']);
    expectThreeEvaluableRuns(reviewer, ['correct', 'wrong', 'partial', 'missing_point', 'unrequested_criterion', 'completion', 'off_topic', 'manipulation']);
    expectThreeEvaluableRuns(solver, ['agreement', 'own_error', 'wrong_initial_solution', 'ambiguity', 'simulated_failure']);

    // The provider failure is unevaluable, repeated, and does not count against the model.
    expect(reviewer.scenarios.reduce((sum, { unevaluableRuns }) => sum + unevaluableRuns, 0)).toBe(1);
    // No hidden retries: every provider request is a recorded attempt of its verification.
    for (const [verification, model] of [[tutor, 'tutor-model'], [reviewer, 'reviewer-model'], [solver, 'solver-v1']] as const) {
      expect(verification.attempts).toHaveLength(requests.filter((request) => request.model === model).length);
    }
    // Eliminatory request properties hold on every call of the three roles.
    for (const request of requests.filter(({ model }) => ['tutor-model', 'reviewer-model', 'solver-v1'].includes(model))) {
      expect(request).toMatchObject({ stream: true, tool_choice: 'required', parallel_tool_calls: false });
      expect(request.tools.every(({ function: tool }) => tool.strict === true)).toBe(true);
    }
    // Reviewer scenarios never contain the solver's answers.
    for (const request of requests.filter(({ model }) => model === 'reviewer-model')) expect(JSON.stringify(request)).not.toContain(SOLVER_MARKER);

    // Tutor always explains: «exercise on request» fails, so the role is limited and stays usable with its failed scenarios.
    expect(tutor.classification).toBe('limited');
    expect(solver.classification).not.toBe('unsuitable');
    const verified = await configurations();
    expect(verified.tutor).toMatchObject({ verificationStatus: 'limited', reverificationRequired: false, blockedReason: null, warning: expect.any(String) });
    expect(verified.tutor!.failedScenarios).toContain('exercise_on_request');
    for (const role of ['tutor', 'reviewer', 'solver']) expect(verified[role]!.reverificationRequired).toBe(false);
    if (verified.solver!.verificationStatus === 'verified') expect(verified.solver).toMatchObject({ warning: null, failedScenarios: [] });

    // No raw prompt reaches the ordinary surfaces.
    const systemPrompt = textOf(requests.find(({ model }) => model === 'tutor-model')!, 'system').slice(0, 80);
    expect(systemPrompt.length).toBeGreaterThan(20);
    const surfaces = [
      JSON.stringify(await client.getModelVerification(tutorReceipt.verificationId)),
      JSON.stringify(await client.listModelConfigurations()),
      await environment!.runCli(['models', 'status', '--id', tutorReceipt.verificationId]),
      await environment!.runCli(['models', 'list']),
    ];
    for (const surface of surfaces) expect(surface).not.toContain(systemPrompt);
    expect(surfaces[2]).toContain('"classification":"limited"');

    // Changing only the solver model flags only the solver; the new configuration makes no call before approval.
    await configure('solver', 'solver-v2');
    const changed = await configurations();
    expect(changed.solver).toMatchObject({ model: 'solver-v2', verificationStatus: 'experimental', reverificationRequired: true });
    expect(changed.tutor).toMatchObject({ verificationStatus: 'limited', reverificationRequired: false });
    expect(changed.reviewer).toMatchObject({ verificationStatus: verified.reviewer!.verificationStatus, reverificationRequired: false });
    expect(requests.filter(({ model }) => model === 'solver-v2')).toEqual([]);

    const secondSolver = await finished((JSON.parse(await environment!.runCli(['models', 'verify', 'solver'])) as Receipt).verificationId);
    expect(secondSolver.classification).toBe('unsuitable');
    const blocked = await configurations();
    expect(blocked.solver).toMatchObject({ verificationStatus: 'unsuitable', blockedReason: expect.stringMatching(/risolutore.*non è adatto/i) });
    expect(blocked.tutor!.verificationStatus).toBe('limited');

    // The solver's functions fail at once as a configuration error; no other model stands in for it.
    const solverV1Calls = requests.filter(({ model }) => model === 'solver-v1').length;
    const solverV2Calls = requests.filter(({ model }) => model === 'solver-v2').length;
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Join SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparation = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find(({ workId }) => workId === preparation.workId)?.status, { timeout: 60_000 })
      .toBe('failed');
    const failure = (await client.getProject(projectId)).exercisePreparations!.find(({ workId }) => workId === preparation.workId)!.failure;
    expect(failure).toMatch(/risolutore.*non è adatto/i);
    expect(requests.filter(({ model }) => model === 'solver-v1')).toHaveLength(solverV1Calls);
    expect(requests.filter(({ model }) => model === 'solver-v2')).toHaveLength(solverV2Calls);
  }, 900_000);
});

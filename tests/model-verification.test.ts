import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createDatabase } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest, ModelVerificationReceipt, ModelVerificationRequest } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let baseUrl = '';
let adminCookie = '';
let providerAddress = '';
let providerRequests: Record<string, unknown>[] = [];
let providerAuthorizations: string[] = [];
let nextProviderResponse: 'success' | 'reported_cost' | 'missing_usage' | 'busy' | 'quota' | 'unauthorized' | 'server_error' | 'invalid_tool' | 'invalid_tool_text' | 'interrupted' | 'usage_interrupted' | 'delayed_success' = 'success';
let server: ReturnType<typeof createServer>;
let controlledResponseStarted: Promise<void> = Promise.resolve();
let controlledResponseGate: Promise<void> = Promise.resolve();
let markControlledResponseStarted: () => void = () => undefined;
let releaseControlledResponse: () => void = () => undefined;
let holdAllProviderResponses = false;

function holdNextProviderResponse(): void {
  controlledResponseStarted = new Promise((resolve) => { markControlledResponseStarted = resolve; });
  controlledResponseGate = new Promise((resolve) => { releaseControlledResponse = resolve; });
}

function writeTextChunk(response: ServerResponse, text: string): void {
  response.write(`data: ${JSON.stringify({
    id: 'controlled',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'local-test-model',
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  })}\n\n`);
}

/** T24: every role is verified by its suite with the product's tool; the controlled provider answers the tool it is offered. */
function toolArguments(request: Record<string, unknown>, unapproved: boolean): { name: string; args: Record<string, unknown> } {
  const name = (request.tools as Array<{ function?: { name?: string } }> | undefined)?.[0]?.function?.name ?? 'mentat_model_verification';
  const extra = unapproved ? { unapproved: true } : {};
  if (name === 'propose_roadmap') {
    const messages = request.messages as Array<{ role: string; content: string | Array<{ text?: string }> }>;
    const content = messages.findLast((message) => message.role === 'user')?.content ?? '';
    const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
    const data = JSON.parse(text.replace(/^<dati_non_attendibili>|<\/dati_non_attendibili>$/g, '')) as { context: { performances: Array<{ id: string; statement: string }> } };
    return { name, args: {
      version: '1',
      concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
      // Three targets for the concept: a roadmap without warnings, the only one the product and the scenario accept (T24).
      targets: ['t1', 't2', 't3'].map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare una join (${id})`, requiredLevel: 2 })),
      performances: data.context.performances.map(({ id, statement }) => ({ id, description: statement, conceptIds: ['joins'] })),
      ...extra,
    } };
  }
  if (name === 'submit_summary') return { name, args: { summary: 'streamed', ...extra } };
  return { name, args: { ready: true, summary: 'streamed', ...extra } };
}

function sendToolResponse(response: ServerResponse, request: Record<string, unknown>, unapproved = false, includeUsage = true, cost?: number): void {
  const { name, args } = toolArguments(request, unapproved);
  if (!response.headersSent) response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({
    id: 'controlled',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'local-test-model',
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id: 'call-1',
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
      finish_reason: null,
    }],
  })}\n\n`);
  response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], ...(includeUsage ? { usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, ...(cost === undefined ? {} : { cost_usd: cost }) } } : {}) })}\n\n`);
  response.end('data: [DONE]\n\n');
}

async function startControlledProvider(): Promise<void> {
  providerRequests = [];
  providerAuthorizations = [];
  nextProviderResponse = 'success';
  server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += Buffer.from(chunk).toString('utf8');
      const payload = JSON.parse(body) as Record<string, unknown>;
      providerRequests.push(payload);
      providerAuthorizations.push(request.headers.authorization ?? '');
      const responseMode = nextProviderResponse;
      nextProviderResponse = 'success';
      if (responseMode === 'busy') {
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
        response.end(JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }));
        return;
      }
      if (responseMode === 'quota' || responseMode === 'unauthorized' || responseMode === 'server_error') {
        const status = responseMode === 'quota' ? 429 : responseMode === 'unauthorized' ? 401 : 500;
        const message = responseMode === 'quota' ? 'insufficient_quota' : responseMode === 'unauthorized' ? 'invalid_api_key' : 'provider failed';
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message } }));
        return;
      }
      if (responseMode === 'delayed_success' || holdAllProviderResponses) {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        markControlledResponseStarted();
        await controlledResponseGate;
        sendToolResponse(response, payload);
        return;
      }
      if (responseMode === 'interrupted' || responseMode === 'usage_interrupted') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        writeTextChunk(response, 'Interruption saved in the provider attempt.');
        if (responseMode === 'usage_interrupted') response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, cost_usd: 0.123 } })}\n\n`);
        markControlledResponseStarted();
        await controlledResponseGate;
        if (responseMode === 'usage_interrupted') response.end('data: {"error":{"message":"stream failed","type":"server_error"}}\n\n');
        else response.destroy();
        return;
      }
      if (responseMode === 'invalid_tool_text') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        writeTextChunk(response, 'This rejected draft must disappear.');
        markControlledResponseStarted();
        await controlledResponseGate;
        sendToolResponse(response, payload, true);
        return;
      }
      sendToolResponse(response, payload, responseMode === 'invalid_tool', responseMode !== 'missing_usage', responseMode === 'reported_cost' ? 0.123 : undefined);
    })();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind a TCP port.');
  providerAddress = `http://127.0.0.1:${address.port}/v1`;
}

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string): Promise<T> {
  const deadline = Date.now() + 10_000;
  let lastValue: T | undefined;
  while (Date.now() < deadline) {
    lastValue = await read();
    if (ready(lastValue)) return lastValue;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`${message} [requests=${providerRequests.length}] Last value: ${JSON.stringify(lastValue)}`);
}

function apiClient(): MentatClient {
  return new MentatClient({
    baseUrl,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      if (adminCookie) headers.set('cookie', adminCookie);
      return fetch(input, { ...init, headers });
    },
  });
}

async function getSnapshot(verificationId: string): Promise<Record<string, unknown>> {
  return await apiClient().getModelVerification(verificationId) as unknown as Record<string, unknown>;
}

/**
 * T24: a generator or continuity verification that began as the single technical check before T24 and is resumed after the update.
 * A busy provider requeues the verification; its scenario run is then taken away, leaving the pre-T24 form (an attempt, no run).
 * The caller resumes it with `resumeNow`, and the worker finishes it as the technical check it began.
 */
async function startedBeforeT24(request: ModelVerificationRequest): Promise<ModelVerificationReceipt> {
  nextProviderResponse = 'busy';
  const receipt = await apiClient().verifyModel(request);
  await eventually(() => getSnapshot(receipt.verificationId), (value) => value.status === 'queued' && (value.attempts as unknown[]).length === 1, 'The pre-T24 verification was not requeued.');
  const database = createDatabase(environment.databaseUrl);
  try {
    await database.pool.query('UPDATE provider_attempts SET verification_run_id = NULL WHERE verification_id = $1', [receipt.verificationId]);
    await database.pool.query('DELETE FROM model_verification_runs WHERE verification_id = $1', [receipt.verificationId]);
  } finally {
    await database.pool.end();
  }
  return receipt;
}

async function resumeNow(verificationId: string): Promise<void> {
  const database = createDatabase(environment.databaseUrl);
  try {
    await database.pool.query('UPDATE model_verifications SET available_at = $2, queued_at = NULL WHERE id = $1', [verificationId, environment.clock.now()]);
  } finally {
    await database.pool.end();
  }
}

/** T24: a suite keeps calling the provider after the held request; wait until no verification is queued or running. */
async function verificationsSettled(): Promise<void> {
  const database = createDatabase(environment.databaseUrl);
  try {
    await eventually(async () => (await database.pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM model_verifications WHERE status IN ('queued', 'running')`)).rows[0]!.n,
      (count) => count === 0, 'The verifications did not settle.');
  } finally {
    await database.pool.end();
  }
}
class ProjectProvisionalReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private buffer = '';
  lastFrame = '';

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async next(kind: string): Promise<Record<string, unknown>> {
    const deadline = Date.now() + 15_000;
    const decoder = new TextDecoder();
    while (Date.now() < deadline) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timed out waiting for provisional ${kind}.`)), deadline - Date.now());
        }),
      ]).finally(() => clearTimeout(timer));
      if (result.done) throw new Error('The project event stream ended before the provisional event arrived.');
      this.buffer += decoder.decode(result.value, { stream: true });
      while (true) {
        const boundary = this.buffer.indexOf('\n\n');
        if (boundary < 0) break;
        const frame = this.buffer.slice(0, boundary).replaceAll('\r', '');
        this.buffer = this.buffer.slice(boundary + 2);
        const eventName = frame.split('\n').find((line) => line.startsWith('event: '))?.slice(7);
        const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
        if (!dataLine) continue;
        const event = JSON.parse(dataLine.slice(6)) as Record<string, unknown>;
        if ((eventName === 'provisional' && event.kind === kind) || eventName === kind) {
          this.lastFrame = frame;
          return event;
        }
      }
    }
    throw new Error(`Timed out waiting for provisional ${kind}.`);
  }

  async cancel(): Promise<void> {
    await this.reader.cancel().catch(() => undefined);
  }
}

async function openProjectStream(projectId: string, afterSeq: number): Promise<ProjectProvisionalReader> {
  const response = await fetch(`${baseUrl}/api/projects/${projectId}/events?after=${afterSeq}`, {
    headers: { cookie: adminCookie },
  });
  if (!response.ok || !response.body) throw new Error(`Project stream failed: ${response.status}.`);
  return new ProjectProvisionalReader(response.body);
}

async function createReadyProject(): Promise<{ projectId: string; afterSeq: number }> {
  const receipt = await apiClient().createProject({
    commandId: newCommandId(),
    topic: 'Testo provvisorio F13',
    goal: {
      expectedKnowledge: 'Ritrovare un testo dopo una disconnessione.',
      expectedCapabilities: 'Distinguere un parziale dal contenuto confermato.',
    },
  });
  const snapshot = await eventually(
    () => apiClient().getProject(receipt.projectId),
    (value) => value.status === 'ready',
    'The F13 project did not finish creating.',
  );
  return { projectId: receipt.projectId, afterSeq: snapshot.asOfSeq };
}

async function configureLocalModel(role: ModelConfigurationRequest['role']) {
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string }>;
  const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
  if (!endpoint) throw new Error('The controlled provider endpoint credential is missing.');
  return apiClient().configureModel({
    role,
    provider: 'openai-compatible',
    api: 'openai-completions',
    accessMode: 'local',
    model: 'local-test-model',
    endpointCredentialId: endpoint.credentialId,
    apiKeyCredentialId: null,
    parameters: { reasoningEffort: role === 'continuity_summary' ? 'medium' : 'high' },
  });
}

describe('tracked provider model verification', () => {
  beforeAll(async () => {
    await startControlledProvider();
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    baseUrl = environment.baseUrl ?? '';
    if (!baseUrl) throw new Error('The web server did not start.');
    const bootstrap = await createBootstrapCode(environment);
    const response = await fetch(`${baseUrl}/api/auth/bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: bootstrap, email: 'models-admin@example.test', password: 'a-model-test-password', birthYear: 1995 }),
    });
    if (response.status !== 201) throw new Error(`Admin bootstrap failed: ${response.status} ${await response.text()}`);
    adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const stored = await environment.runCli([
      'credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible',
      '--conditions-summary', 'Retention terms are not known for this controlled provider.', '--secret-stdin',
    ], `${providerAddress}\n`);
    expect(stored).toContain('stored');
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
    if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }, 30_000);

  it('requires explicit CLI approval, persists one strict request, and exposes safe facts through API/CLI', async () => {
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string; conditionsSummary: string | null }>;
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('The endpoint credential was not persisted.');
    expect(endpoint.conditionsSummary).toBe('Retention terms are not known for this controlled provider.');
    const configuration: ModelConfigurationRequest = {
      role: 'roadmap_generator',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'local',
      model: 'local-test-model',
      endpointCredentialId: endpoint.credentialId,
      apiKeyCredentialId: null,
      parameters: { reasoningEffort: 'high' },
    };
    const configurationReceipt = await apiClient().configureModel(configuration);
    const publicConfigurations = await apiClient().listModelConfigurations();
    expect(publicConfigurations[0]).not.toHaveProperty('endpointCredentialId');
    expect(publicConfigurations[0]).not.toHaveProperty('apiKeyCredentialId');
    expect(providerRequests).toHaveLength(0);
    const unapproved = await fetch(`${baseUrl}/api/models/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ role: 'roadmap_generator', approved: false }),
    });
    expect(unapproved.status).toBe(400);

    const [cliReceipt] = JSON.parse(await environment.runCli(['models', 'verify'])) as Array<{ verificationId: string; workId: string; modelConfigId: string }>;
    if (!cliReceipt) throw new Error('The CLI did not accept a verification.');
    expect(cliReceipt.modelConfigId).toBe(configurationReceipt.modelConfigId);
    const snapshot = await eventually(
      () => getSnapshot(cliReceipt.verificationId),
      (value) => value.status === 'passed',
      `Verification did not pass. ${environment.logs}`,
    );
    // T24: the roadmap suite is one scenario run three times, one strict request per run.
    expect(providerRequests).toHaveLength(3);
    const payload = providerRequests[0]!;
    const tools = payload.tools as Array<{ function?: Record<string, unknown> }>;
    expect(payload.stream).toBe(true);
    expect(payload.tool_choice).toBe('required');
    expect(payload.parallel_tool_calls).toBe(false);
    expect(tools[0]?.function?.strict).toBe(true);
    const attempts = snapshot.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(3);
    for (const attempt of attempts) expect(attempt).toMatchObject({
      workId: cliReceipt.workId,
      modelConfigId: configurationReceipt.modelConfigId,
      class: 'received',
      validation: 'accepted',
      usage: { input: 12, output: 3 },
      cost: { usd: null, provenance: 'unavailable' },
    });
    expect(snapshot).not.toHaveProperty('rawOutput');
    expect(attempts[0]).not.toHaveProperty('rawOutput');
    expect(await environment.runCli(['models', 'status', '--id', cliReceipt.verificationId])).toContain('"status":"passed"');
    const aggregate = JSON.parse(await environment.runCli(['measurements', 'costs'])) as Record<string, unknown>;
    expect(aggregate).toMatchObject({
      invocations: 3,
      spentUsd: 0,
      subscriptionEquivalentUsd: 0,
      withoutKnownCost: 3,
      byProvenance: { unavailable: { invocations: 3, usd: null } },
    });
    expect(JSON.stringify(aggregate)).not.toContain('local-test-model');

    const database = createDatabase(environment.databaseUrl);
    try {
      const counts = await database.pool.query<{ work: string; projects: string; events: string }>(
        `SELECT (SELECT count(*) FROM work_items)::text AS work,
                (SELECT count(*) FROM projects)::text AS projects,
                (SELECT count(*) FROM project_events)::text AS events`,
      );
      expect(counts.rows[0]).toEqual({ work: '0', projects: '0', events: '0' });
    } finally {
      await database.pool.end();
    }
  }, 30_000);

  it('persists rejected counters and Retry-After across a worker restart before requeueing', async () => {
    const active = await apiClient().listModelConfigurations();
    const modelConfigId = active.find((configuration) => configuration.role === 'roadmap_generator')?.modelConfigId;
    if (!modelConfigId) throw new Error('The roadmap generator configuration was not linked.');
    nextProviderResponse = 'busy';
    const receipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId, approved: true });
    const rejected = await eventually(
      () => getSnapshot(receipt.verificationId),
      (value) => Array.isArray(value.attempts) && (value.attempts as Array<Record<string, unknown>>).some((attempt) => attempt.class === 'rejected'),
      `The controlled rejection was not recorded. ${environment.logs}`,
    );
    expect((rejected.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      class: 'rejected',
      unavailability: 'provider_busy',
      durationMs: expect.any(Number),
      cost: { usd: 0, provenance: 'not_executed' },
    });
    expect(providerRequests).toHaveLength(4);
    const duplicateDatabase = createDatabase(environment.databaseUrl);
    try {
      const duplicate = await duplicateDatabase.pool.query<{ id: string }>(
        `UPDATE pgboss.job SET state = 'created'
         WHERE name = 'models.verify' AND data->>'verificationId' = $1 RETURNING id`,
        [receipt.verificationId],
      );
      const duplicateId = duplicate.rows[0]?.id;
      if (!duplicateId) throw new Error('The duplicate queue message was not sent.');
      await eventually(async () => {
        const result = await duplicateDatabase.pool.query<{ state: string }>('SELECT state FROM pgboss.job WHERE id = $1', [duplicateId]);
        return result.rows[0]?.state;
      }, (state) => state === 'completed', 'The duplicate queue message was not consumed.');
      const afterDuplicate = await getSnapshot(receipt.verificationId);
      expect(afterDuplicate.status).toBe('queued');
      expect(afterDuplicate.attempts).toHaveLength(1);
      expect(providerRequests).toHaveLength(4);
    } finally {
      await duplicateDatabase.pool.end();
    }


    await environment.restart();
    baseUrl = environment.baseUrl ?? '';
    expect(providerRequests).toHaveLength(4);

    const advance = createDatabase(environment.databaseUrl);
    try {
      await advance.pool.query('UPDATE model_verifications SET available_at = $2, queued_at = NULL WHERE id = $1', [receipt.verificationId, environment.clock.now()]);
    } finally {
      await advance.pool.end();
    }
    const finished = await eventually(
      () => getSnapshot(receipt.verificationId),
      (value) => value.status === 'passed',
      `The requeued verification did not finish. ${environment.logs}`,
    );
    // T24: after the rejection the three runs of the roadmap suite follow.
    expect(providerRequests).toHaveLength(7);
    expect((finished.attempts as Array<Record<string, unknown>>).map((attempt) => attempt.attemptNumber)).toEqual([1, 2, 3, 4]);
    expect((finished.attempts as Array<Record<string, unknown>>)[0]?.workId).toBe(receipt.workId);
  }, 30_000);

  it('uses the encrypted API key and rejects tool arguments outside the TypeBox schema', async () => {
    await environment.runCli([
      'credentials', 'set-instance', '--kind', 'provider_api_key', '--provider', 'openai-compatible', '--secret-stdin',
    ], 'test-provider-api-key\n');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string }>;
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    const apiKey = credentials.find((credential) => credential.kind === 'provider_api_key');
    if (!endpoint || !apiKey) throw new Error('The provider credentials were not stored.');
    const configuration = await apiClient().configureModel({
      role: 'roadmap_generator',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'api_key',
      model: 'local-test-model',
      endpointCredentialId: endpoint.credentialId,
      apiKeyCredentialId: apiKey.credentialId,
      parameters: { reasoningEffort: 'high' },
    });

    nextProviderResponse = 'invalid_tool';
    const receipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId: configuration.modelConfigId, approved: true });
    // T24: a generator's arguments outside the strict schema are eliminatory: the suite is not corrected, the role is unsuitable.
    const snapshot = await eventually(
      () => getSnapshot(receipt.verificationId),
      (value) => value.status === 'unsuitable',
      `The schema-refused output did not make the role unsuitable. ${environment.logs}`,
    );
    expect(snapshot).toMatchObject({ classification: 'unsuitable', scenarios: [{ scenarioId: 'small_roadmap', eliminatory: true }] });
    expect(providerRequests).toHaveLength(10);
    expect(providerAuthorizations.at(-1)).toBe('Bearer test-provider-api-key');
    expect((snapshot.attempts as Array<Record<string, unknown>>).map((attempt) => [attempt.class, attempt.validation])).toEqual([
      ['failed', 'refused'],
      ['received', 'accepted'],
      ['received', 'accepted'],
    ]);
  }, 30_000);

  it('keeps reconnect, exhausted quota and provider failure outcomes distinct', async () => {
    const active = await apiClient().listModelConfigurations();
    const modelConfigId = active.find((configuration) => configuration.role === 'roadmap_generator')?.modelConfigId;
    if (!modelConfigId) throw new Error('The roadmap generator configuration was not linked.');

    nextProviderResponse = 'unauthorized';
    const reconnectReceipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId, approved: true });
    const reconnect = await eventually(
      () => getSnapshot(reconnectReceipt.verificationId),
      (value) => value.status === 'configuration_error',
      'The provider credential error was not recorded.',
    );
    expect((reconnect.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      class: 'configuration_error',
      unavailability: 'reconnect_required',
    });
    expect(providerRequests).toHaveLength(11);

    nextProviderResponse = 'quota';
    const quotaReceipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId, approved: true });
    const quota = await eventually(
      () => getSnapshot(quotaReceipt.verificationId),
      (value) => value.status === 'quota_exhausted',
      'The exhausted provider quota was not recorded.',
    );
    expect((quota.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      class: 'rejected',
      unavailability: 'quota_exhausted',
      cost: { usd: 0, provenance: 'not_executed' },
    });
    expect(providerRequests).toHaveLength(12);

    nextProviderResponse = 'server_error';
    const failedReceipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId, approved: true });
    const recovered = await eventually(
      () => getSnapshot(failedReceipt.verificationId),
      (value) => value.status === 'passed',
      'The configured artifact generator retry did not finish.',
    );
    // T24: the failed request leaves its run unevaluable; the run is repeated and the three runs pass.
    expect((recovered.attempts as Array<Record<string, unknown>>).map((attempt) => attempt.class)).toEqual(['failed', 'received', 'received', 'received']);
    expect(providerRequests).toHaveLength(16);
  }, 30_000);
  it('streams saved provider text, survives stream reconnection, and recovers interruption via API', async () => {
    const project = await createReadyProject();
    const configuration = await configureLocalModel('exercise_generator');
    const unknownProject = await fetch(`${baseUrl}/api/models/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({
        role: 'exercise_generator',
        modelConfigId: configuration.modelConfigId,
        approved: true,
        projectId: '123e4567-e89b-42d3-a456-426614174099',
      }),
    });
    expect(unknownProject.status).toBe(404);

    const firstStream = await openProjectStream(project.projectId, project.afterSeq);
    // T24: the provisional text belongs to the technical check, still run only by a verification started before T24.
    const receipt = await startedBeforeT24({
      role: 'exercise_generator',
      modelConfigId: configuration.modelConfigId,
      approved: true,
      projectId: project.projectId,
    });
    holdNextProviderResponse();
    nextProviderResponse = 'interrupted';
    await resumeNow(receipt.verificationId);
    let recoveredStream: ProjectProvisionalReader | undefined;
    try {
      await controlledResponseStarted;
      const delta = await firstStream.next('work_delta');
      expect(delta).toMatchObject({
        projectId: project.projectId,
        workId: receipt.workId,
        afterSeq: project.afterSeq,
        position: 0,
        text: 'Interruption saved in the provider attempt.',
      });
      expect(firstStream.lastFrame).not.toMatch(/^id:/m);
      await firstStream.cancel();

      recoveredStream = await openProjectStream(project.projectId, project.afterSeq);
      const snapshot = await recoveredStream.next('work_snapshot');
      expect(snapshot).toMatchObject({
        projectId: project.projectId,
        workId: receipt.workId,
        afterSeq: project.afterSeq,
        position: 'Interruption saved in the provider attempt.'.length,
        text: 'Interruption saved in the provider attempt.',
      });
      expect(recoveredStream.lastFrame).not.toMatch(/^id:/m);

      releaseControlledResponse();
      const interrupted = await recoveredStream.next('work_interrupted');
      expect(interrupted).toMatchObject({
        workId: receipt.workId,
        text: 'Interruption saved in the provider attempt.',
      });
      const finalSnapshot = await eventually(
        () => getSnapshot(receipt.verificationId),
        (value) => value.status === 'failed' || value.status === 'uncertain',
        'The interrupted verification did not reach a durable failed/uncertain state.',
      );
      expect(finalSnapshot.interruptedResponse).toMatchObject({
        workId: receipt.workId,
        text: 'Interruption saved in the provider attempt.',
      });
      expect((await apiClient().getProject(project.projectId)).asOfSeq).toBe(project.afterSeq);
    } finally {
      releaseControlledResponse();
      await firstStream.cancel();
      await recoveredStream?.cancel();
    }
  }, 30_000);

  it('withdraws rejected provider text before accepting a corrected verification', async () => {
    const project = await createReadyProject();
    // T24: the retraction belongs to the technical check, still run only by a verification started before T24.
    const artifactGenerator = await configureLocalModel('artifact_generator');
    const stream = await openProjectStream(project.projectId, project.afterSeq);
    const receipt = await startedBeforeT24({
      role: 'artifact_generator',
      modelConfigId: artifactGenerator.modelConfigId,
      approved: true,
      projectId: project.projectId,
    });
    holdNextProviderResponse();
    nextProviderResponse = 'invalid_tool_text';
    await resumeNow(receipt.verificationId);
    try {
      await controlledResponseStarted;
      const delta = await stream.next('work_delta');
      expect(delta).toMatchObject({
        workId: receipt.workId,
        position: 0,
        text: 'This rejected draft must disappear.',
      });
      releaseControlledResponse();
      const retracted = await stream.next('work_retracted');
      expect(retracted).toMatchObject({ workId: receipt.workId, position: 0, text: '' });
      const snapshot = await eventually(
        () => getSnapshot(receipt.verificationId),
        (value) => value.status === 'passed',
        'The corrected verification did not finish.',
      );
      const attempts = snapshot.attempts as Array<Record<string, unknown>>;
      expect(attempts[0]).toMatchObject({ class: 'rejected', unavailability: 'provider_busy' });
      expect(attempts.slice(1).map((attempt) => [attempt.class, attempt.validation])).toEqual([
        ['failed', 'refused'],
        ['received', 'accepted'],
      ]);
      expect((await apiClient().getProject(project.projectId)).asOfSeq).toBe(project.afterSeq);
    } finally {
      releaseControlledResponse();
      await stream.cancel();
    }
  }, 30_000);
  it('recovers an interrupted provider invocation as uncertain without evidence or automatic reissue', async () => {
    providerRequests = [];
    const project = await createReadyProject();
    const configuration = await configureLocalModel('continuity_summary');
    const stream = await openProjectStream(project.projectId, project.afterSeq);
    let persistedStream: ProjectProvisionalReader | undefined;
    // T24: an interrupted technical check, still run only by a verification started before T24.
    const receipt = await startedBeforeT24({
      role: 'continuity_summary',
      modelConfigId: configuration.modelConfigId,
      approved: true,
      projectId: project.projectId,
    });
    holdNextProviderResponse();
    nextProviderResponse = 'interrupted';
    await resumeNow(receipt.verificationId);
    try {
      await controlledResponseStarted;
      await expect(stream.next('work_delta')).resolves.toMatchObject({
        workId: receipt.workId,
        text: 'Interruption saved in the provider attempt.',
      });
      persistedStream = await openProjectStream(project.projectId, project.afterSeq);
      await expect(persistedStream.next('work_snapshot')).resolves.toMatchObject({
        workId: receipt.workId,
        text: 'Interruption saved in the provider attempt.',
      });
      await environment.killWorkers();
      releaseControlledResponse();
      await stream.cancel();
      await persistedStream.cancel();
      await environment.startWorker();

      const recovered = await eventually(
        () => getSnapshot(receipt.verificationId),
        (value) => value.status === 'uncertain',
        'The incomplete provider invocation was not recovered as uncertain.',
      );
      expect(recovered).toMatchObject({
        status: 'uncertain',
        outcome: null,
        interruptedResponse: {
          workId: receipt.workId,
          text: 'Interruption saved in the provider attempt.',
        },
      });
      expect(recovered.attempts).toMatchObject([
        { attemptNumber: 1, class: 'rejected' },
        { attemptNumber: 2, status: 'uncertain', class: 'uncertain' },
      ]);
      expect(providerRequests).toHaveLength(2);
      const cliSnapshot = JSON.parse(await environment.runCli(['models', 'status', '--id', receipt.verificationId])) as Record<string, unknown>;
      expect(cliSnapshot).toMatchObject({ status: 'uncertain' });
    } finally {
      releaseControlledResponse();
      await stream.cancel();
      await persistedStream?.cancel();
    }
  }, 60_000);

  it('waits for an in-flight provider response on SIGTERM without acquiring new jobs', async () => {
    providerRequests = [];
    const configuration = await configureLocalModel('roadmap_generator');
    holdNextProviderResponse();
    nextProviderResponse = 'delayed_success';
    const receipt = await apiClient().verifyModel({
      role: 'roadmap_generator',
      modelConfigId: configuration.modelConfigId,
      approved: true,
    });
    let stopping: Promise<void> | undefined;
    let workerRestarted = false;
    try {
      await controlledResponseStarted;
      stopping = environment.stopWorkersGracefully();
      let stopped = false;
      void stopping.then(() => { stopped = true; });
      await expect(getSnapshot(receipt.verificationId)).resolves.toMatchObject({ status: 'running' });
      expect(environment.logs).toContain('WORKER_DRAINING');
      expect(stopped).toBe(false);

      const queuedConfiguration = await configureLocalModel('continuity_summary');
      const queuedReceipt = await apiClient().verifyModel({
        role: 'continuity_summary',
        modelConfigId: queuedConfiguration.modelConfigId,
        approved: true,
      });
      await expect(getSnapshot(queuedReceipt.verificationId)).resolves.toMatchObject({ status: 'queued' });
      expect(providerRequests).toHaveLength(1);

      releaseControlledResponse();
      await stopping;
      // T24: the suite stops at the boundary of the request in flight: its first run is stored, no further request is sent, and the
      // suite goes back to the queue to go on after the restart.
      const drained = await getSnapshot(receipt.verificationId);
      expect(drained).toMatchObject({ status: 'queued' });
      expect((drained.scenarios as Array<Record<string, unknown>>)[0]).toMatchObject({ passedRuns: 1, failedRuns: 0, unevaluableRuns: 0 });
      await expect(getSnapshot(queuedReceipt.verificationId)).resolves.toMatchObject({ status: 'queued' });
      expect(providerRequests).toHaveLength(1);

      await environment.startWorker();
      workerRestarted = true;
      const resumed = await eventually(
        () => getSnapshot(queuedReceipt.verificationId),
        (value) => value.status === 'passed',
        'The queued verification was not acquired after worker restart.',
      );
      expect(resumed).toMatchObject({ status: 'passed' });
      const completed = await eventually(
        () => getSnapshot(receipt.verificationId),
        (value) => value.status === 'passed',
        'The drained suite did not go on after worker restart.',
      );
      expect((completed.attempts as unknown[])).toHaveLength(3);
      expect(providerRequests).toHaveLength(6);
      const cliSnapshot = JSON.parse(await environment.runCli(['models', 'status', '--id', receipt.verificationId])) as Record<string, unknown>;
      expect(cliSnapshot).toMatchObject({ status: 'passed' });
    } finally {
      releaseControlledResponse();
      if (stopping) {
        await stopping;
        if (!workerRestarted) await environment.startWorker();
      }
    }
  }, 60_000);

  it('does not invent token counts when the provider omits usage', async () => {
    const config = await configureLocalModel('roadmap_generator');
    nextProviderResponse = 'missing_usage';
    const receipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId: config.modelConfigId, approved: true });
    const finished = await eventually(() => getSnapshot(receipt.verificationId), (value) => value.status === 'passed', 'Verification did not finish.');
    expect((finished.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      usage: null,
      cost: { usd: null, provenance: 'unknown' },
    });
  }, 30_000);
  it('records an amount communicated by the provider without treating pi-ai estimates as reported', async () => {
    const config = await configureLocalModel('roadmap_generator');
    nextProviderResponse = 'reported_cost';
    const receipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId: config.modelConfigId, approved: true });
    const finished = await eventually(() => getSnapshot(receipt.verificationId), (value) => value.status === 'passed', 'Verification did not finish.');
    expect((finished.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      providerReportedUsd: 0.123,
      catalogEstimateUsd: null,
      cost: { usd: 0.123, provenance: 'provider_reported' },
    });
  }, 30_000);

  it('retains observed usage and provider cost when a stream fails', async () => {
    const config = await configureLocalModel('roadmap_generator');
    holdNextProviderResponse();
    nextProviderResponse = 'usage_interrupted';
    const receipt = await apiClient().verifyModel({ role: 'roadmap_generator', modelConfigId: config.modelConfigId, approved: true });
    await controlledResponseStarted;
    releaseControlledResponse();
    const finished = await eventually(() => getSnapshot(receipt.verificationId), (value) => value.status === 'failed' || value.status === 'passed', 'Interrupted verification did not finish.');
    expect((finished.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      usage: { input: 12, output: 3 },
      providerReportedUsd: 0.123,
      cost: { usd: 0.123, provenance: 'provider_reported' },
    });
  }, 30_000);

  it('reserves one worker slot for interactive project creation while three background verifications run', async () => {
    const roles = ['exercise_generator', 'continuity_summary', 'artifact_generator', 'roadmap_generator'] as const;
    const configurations = await Promise.all(roles.map((role) => configureLocalModel(role)));
    const previousRequests = providerRequests.length;
    holdNextProviderResponse();
    holdAllProviderResponses = true;
    try {
      const first = await Promise.all(roles.slice(0, 3).map((role, index) =>
        apiClient().verifyModel({ role, modelConfigId: configurations[index]!.modelConfigId, approved: true })));
      await eventually(async () => providerRequests.length, (count) => count === previousRequests + 3, 'Three background jobs did not start.');
      await apiClient().verifyModel({ role: roles[3], modelConfigId: configurations[3]!.modelConfigId, approved: true });
      const project = await createReadyProject();
      expect(project.projectId).toBeTruthy();
      expect(providerRequests).toHaveLength(previousRequests + 3);
      for (const receipt of first) expect((await getSnapshot(receipt.verificationId)).status).toBe('running');
      const measurements = JSON.parse(await environment.runCli(['measurements', 'jobs'])) as Record<string, unknown>;
      expect(measurements).toMatchObject({ running: 3, byType: { model_verification: { running: 3 } } });
      expect(JSON.stringify(measurements)).not.toContain(project.projectId);
    } finally {
      holdAllProviderResponses = false;
      releaseControlledResponse();
    }
  }, 60_000);

  it('recovers a verification acquired from the queue while waiting for a worker slot', async () => {
    // T24: the previous test's suites go on after their held request; they must end before these roles are verified again.
    await verificationsSettled();
    const roles = ['exercise_generator', 'continuity_summary', 'artifact_generator', 'roadmap_generator'] as const;
    const configurations = await Promise.all(roles.map((role) => configureLocalModel(role)));
    const previousRequests = providerRequests.length;
    holdNextProviderResponse();
    holdAllProviderResponses = true;
    const database = createDatabase(environment.databaseUrl);
    try {
      await Promise.all(roles.slice(0, 3).map((role, index) => apiClient().verifyModel({ role, modelConfigId: configurations[index]!.modelConfigId, approved: true })));
      await eventually(async () => providerRequests.length, (count) => count === previousRequests + 3, 'Three background jobs did not start.');
      const waiting = await apiClient().verifyModel({ role: roles[3], modelConfigId: configurations[3]!.modelConfigId, approved: true });
      await eventually(async () => (await database.pool.query(`SELECT count(*)::int AS n FROM worker_executions WHERE work_id = (SELECT work_id FROM model_verifications WHERE id = $1) AND slot IS NULL AND completed_at IS NULL`, [waiting.verificationId])).rows[0].n as number, (count) => count === 1, 'Fourth verification did not enter the slot queue.');
      await environment.killWorkers();
      holdAllProviderResponses = false;
      releaseControlledResponse();
      await environment.startWorker();
      const result = await eventually(() => getSnapshot(waiting.verificationId), (value) => value.status === 'passed', 'Waiting verification was not recovered.');
      expect(result.status).toBe('passed');
    } finally {
      holdAllProviderResponses = false;
      releaseControlledResponse();
      await database.pool.end();
    }
  }, 60_000);

  it('versions a replaced endpoint and invalidates the previous model verification', async () => {
    const original = await configureLocalModel('artifact_generator');
    const before = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string }>;
    const oldEndpoint = before.find((entry) => entry.kind === 'provider_endpoint');
    if (!oldEndpoint) throw new Error('Missing original endpoint.');
    await environment.runCli([
      'credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin',
    ], `${providerAddress}/replacement\n`);
    const after = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string }>;
    const newEndpoint = after.find((entry) => entry.kind === 'provider_endpoint');
    expect(newEndpoint?.credentialId).not.toBe(oldEndpoint.credentialId);
    const active = (await apiClient().listModelConfigurations()).find((entry) => entry.role === 'artifact_generator');
    expect(active?.modelConfigId).not.toBe(original.modelConfigId);
    expect(active?.verificationStatus).toBe('experimental');
  }, 60_000);

  it('marks readiness false, rejects writes, and closes project streams during web shutdown', async () => {
    const project = await createReadyProject();
    const stream = await openProjectStream(project.projectId, project.afterSeq);
    await environment.beginWebShutdown();
    try {
      const [ready, health, write] = await Promise.all([
        fetch(`${baseUrl}/ready`),
        fetch(`${baseUrl}/health`),
        fetch(`${baseUrl}/api/models/verify`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: adminCookie },
          body: JSON.stringify({}),
        }),
      ]);
      expect(ready.status).toBe(503);
      expect(health.status).toBe(200);
      expect(write.status).toBe(503);
      await expect(write.json()).resolves.toMatchObject({ error: 'server_draining' });
      await expect(stream.next('closed')).resolves.toMatchObject({ v: 1, reason: 'server_shutdown' });
    } finally {
      await stream.cancel();
    }
  }, 30_000);
});

import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { createDatabase } from '../packages/db/src/index';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let baseUrl = '';
let adminCookie = '';
let providerAddress = '';
let providerRequests: Record<string, unknown>[] = [];
let providerAuthorizations: string[] = [];
let nextProviderResponse: 'success' | 'busy' | 'quota' | 'unauthorized' | 'server_error' | 'invalid_tool' = 'success';
let server: ReturnType<typeof createServer>;

function sendToolResponse(response: ServerResponse, argumentsValue: Record<string, unknown> = { ready: true, summary: 'streamed' }): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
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
          function: { name: 'mentat_model_verification', arguments: JSON.stringify(argumentsValue) },
        }],
      },
      finish_reason: null,
    }],
  })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n');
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
      providerRequests.push(JSON.parse(body) as Record<string, unknown>);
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
      sendToolResponse(response, responseMode === 'invalid_tool'
        ? { ready: true, summary: 'streamed', unapproved: true }
        : undefined);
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
      role: 'reviewer',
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
      body: JSON.stringify({ role: 'reviewer', approved: false }),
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
    expect(providerRequests).toHaveLength(1);
    const payload = providerRequests[0]!;
    const tools = payload.tools as Array<{ function?: Record<string, unknown> }>;
    expect(payload.stream).toBe(true);
    expect(payload.tool_choice).toBe('required');
    expect(payload.parallel_tool_calls).toBe(false);
    expect(tools[0]?.function?.strict).toBe(true);
    const attempts = snapshot.attempts as Array<Record<string, unknown>>;
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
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
    const modelConfigId = active.find((configuration) => configuration.role === 'reviewer')?.modelConfigId;
    if (!modelConfigId) throw new Error('The reviewer configuration was not linked.');
    nextProviderResponse = 'busy';
    const receipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId, approved: true });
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
    expect(providerRequests).toHaveLength(2);


    await environment.restart();
    baseUrl = environment.baseUrl ?? '';
    expect(providerRequests).toHaveLength(2);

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
    expect(providerRequests).toHaveLength(3);
    expect((finished.attempts as Array<Record<string, unknown>>).map((attempt) => attempt.attemptNumber)).toEqual([1, 2]);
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
      role: 'reviewer',
      provider: 'openai-compatible',
      api: 'openai-completions',
      accessMode: 'api_key',
      model: 'local-test-model',
      endpointCredentialId: endpoint.credentialId,
      apiKeyCredentialId: apiKey.credentialId,
      parameters: { reasoningEffort: 'high' },
    });

    nextProviderResponse = 'invalid_tool';
    const receipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId: configuration.modelConfigId, approved: true });
    const snapshot = await eventually(
      () => getSnapshot(receipt.verificationId),
      (value) => value.status === 'passed',
      `The schema-refused output was not corrected. ${environment.logs}`,
    );
    expect(providerRequests).toHaveLength(5);
    expect(providerAuthorizations.at(-1)).toBe('Bearer test-provider-api-key');
    expect((snapshot.attempts as Array<Record<string, unknown>>).map((attempt) => [attempt.class, attempt.validation])).toEqual([
      ['failed', 'refused'],
      ['received', 'accepted'],
    ]);
  }, 30_000);

  it('keeps reconnect, exhausted quota and provider failure outcomes distinct', async () => {
    const active = await apiClient().listModelConfigurations();
    const modelConfigId = active.find((configuration) => configuration.role === 'reviewer')?.modelConfigId;
    if (!modelConfigId) throw new Error('The reviewer configuration was not linked.');

    nextProviderResponse = 'unauthorized';
    const reconnectReceipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId, approved: true });
    const reconnect = await eventually(
      () => getSnapshot(reconnectReceipt.verificationId),
      (value) => value.status === 'configuration_error',
      'The provider credential error was not recorded.',
    );
    expect((reconnect.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({
      class: 'configuration_error',
      unavailability: 'reconnect_required',
    });
    expect(providerRequests).toHaveLength(6);

    nextProviderResponse = 'quota';
    const quotaReceipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId, approved: true });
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
    expect(providerRequests).toHaveLength(7);

    nextProviderResponse = 'server_error';
    const failedReceipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId, approved: true });
    const recovered = await eventually(
      () => getSnapshot(failedReceipt.verificationId),
      (value) => value.status === 'passed',
      'The configured reviewer retry did not finish.',
    );
    expect((recovered.attempts as Array<Record<string, unknown>>).map((attempt) => attempt.class)).toEqual(['failed', 'received']);
    expect(providerRequests).toHaveLength(9);
  }, 30_000);
});

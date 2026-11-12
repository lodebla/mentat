import { createServer, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ModelConfigurationRequest } from '../packages/contract/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let baseUrl = '';
let adminCookie = '';
let providerAddress = '';
let providerRequests: Record<string, unknown>[] = [];
let providerCall = 0;
let server: ReturnType<typeof createServer>;

function sendToolResponse(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call-1","type":"function","function":{"name":"mentat_model_verification","arguments":"{\\"ready\\":true,\\"summary\\":\\"streamed\\"}"}}]},"finish_reason":null}]}\n\n');
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\n');
  response.end('data: [DONE]\n\n');
}

async function startControlledProvider(): Promise<void> {
  providerRequests = [];
  providerCall = 0;
  server = createServer((request, response) => {
    void (async () => {
      let body = '';
      for await (const chunk of request) body += Buffer.from(chunk).toString('utf8');
      providerRequests.push(JSON.parse(body) as Record<string, unknown>);
      providerCall += 1;
      if (providerCall === 2) {
        response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '45' });
        response.end(JSON.stringify({ error: { message: 'Rate limit reached', type: 'rate_limit_error' } }));
        return;
      }
      sendToolResponse(response);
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
  while (Date.now() < deadline) {
    const value = await read();
    if (ready(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(message);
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
      body: JSON.stringify({ code: bootstrap, email: 'models-admin@example.test', password: 'a-model-test-password' }),
    });
    if (response.status !== 201) throw new Error(`Admin bootstrap failed: ${response.status} ${await response.text()}`);
    adminCookie = response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    const stored = await environment.runCli([
      'credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin',
    ], `${providerAddress}\n`);
    expect(stored).toContain('stored');
  }, 90_000);

  afterAll(async () => {
    await environment?.close();
    if (server) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }, 30_000);

  it('requires explicit CLI approval, persists one strict request, and exposes safe facts through API/CLI', async () => {
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as Array<{ credentialId: string; kind: string }>;
    const endpoint = credentials.find((credential) => credential.kind === 'provider_endpoint');
    if (!endpoint) throw new Error('The endpoint credential was not persisted.');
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
    const pendingBeforeApproval = new Pool({ connectionString: environment.databaseUrl });
    try {
      const count = await pendingBeforeApproval.query<{ count: number }>('SELECT count(*)::int AS count FROM model_verifications');
      expect(count.rows[0]?.count).toBe(0);
    } finally {
      await pendingBeforeApproval.end();
    }
    const unapproved = await fetch(`${baseUrl}/api/models/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: adminCookie },
      body: JSON.stringify({ role: 'reviewer', approved: false }),
    });
    expect(unapproved.status).toBe(400);

    const cliReceipt = JSON.parse(await environment.runCli(['models', 'verify', '--role', 'reviewer'])) as { verificationId: string; workId: string; modelConfigId: string };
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

    const database = new Pool({ connectionString: environment.databaseUrl });
    try {
      const counts = await database.query<{ work: string; projects: string; events: string }>(
        `SELECT (SELECT count(*) FROM work_items)::text AS work,
                (SELECT count(*) FROM projects)::text AS projects,
                (SELECT count(*) FROM project_events)::text AS events`,
      );
      expect(counts.rows[0]).toEqual({ work: '0', projects: '0', events: '0' });
    } finally {
      await database.end();
    }
  }, 30_000);

  it('persists rejected counters and Retry-After across a worker restart before requeueing', async () => {
    const active = await apiClient().listModelConfigurations();
    const modelConfigId = active.find((configuration) => configuration.role === 'reviewer')?.modelConfigId;
    if (!modelConfigId) throw new Error('The reviewer configuration was not linked.');
    const receipt = await apiClient().verifyModel({ role: 'reviewer', modelConfigId, approved: true });
    const rejected = await eventually(
      () => getSnapshot(receipt.verificationId),
      (value) => Array.isArray(value.attempts) && (value.attempts as Array<Record<string, unknown>>).some((attempt) => attempt.class === 'rejected'),
      `The controlled rejection was not recorded. ${environment.logs}`,
    );
    expect((rejected.attempts as Array<Record<string, unknown>>)[0]).toMatchObject({ class: 'rejected', unavailability: 'provider_busy', cost: { usd: 0, provenance: 'not_executed' } });
    expect(providerRequests).toHaveLength(2);

    const database = new Pool({ connectionString: environment.databaseUrl });
    try {
      const queued = await database.query<{ status: string; consecutive_rejections: number; waited_ms: number; available_at: Date }>(
        'SELECT status, consecutive_rejections, waited_ms, available_at FROM model_verifications WHERE id = $1',
        [receipt.verificationId],
      );
      expect(queued.rows[0]?.status).toBe('queued');
      expect(queued.rows[0]?.consecutive_rejections).toBe(1);
      expect(queued.rows[0]?.waited_ms).toBe(45_000);
      expect(queued.rows[0]?.available_at.getTime()).toBe(environment.clock.now().getTime() + 45_000);
    } finally {
      await database.end();
    }

    await environment.restart();
    baseUrl = environment.baseUrl ?? '';
    expect(providerRequests).toHaveLength(2);

    const advance = new Pool({ connectionString: environment.databaseUrl });
    try {
      await advance.query('UPDATE model_verifications SET available_at = $2, queued_at = NULL WHERE id = $1', [receipt.verificationId, environment.clock.now()]);
    } finally {
      await advance.end();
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
});

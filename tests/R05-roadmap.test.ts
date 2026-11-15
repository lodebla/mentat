import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase } from '../packages/db/src/index';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let cookie = '';
let providerAddress = '';
let providerInput = '';
let performanceId = '';
let projectId = '';
let invalidResponses = 0;
let warningResponses = 0;
let providerFaults = 0;
let providerCalls = 0;
let holdProvider: (() => void) | null = null;
let releaseProvider: (() => void) | null = null;
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

beforeAll(async () => {
  server = createServer((request, response) => {
    request.on('data', (chunk: Buffer) => { providerInput += chunk.toString('utf8'); });
    request.on('end', () => {
      providerCalls += 1;
      if (providerFaults > 0) {
        providerFaults -= 1;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{"error":"provider failure"}');
        return;
      }
      const invalid = invalidResponses > 0;
      if (invalid) invalidResponses -= 1;
      const warning = warningResponses > 0;
      if (warning) warningResponses -= 1;
      const proposal = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: invalid ? ['joins'] : [] }],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scrivere una join', requiredLevel: 3 },
          { id: 't3', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 3 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: warning ? [] : ['joins'] }],
      };
      const respond = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_roadmap', arguments: JSON.stringify(proposal) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
      };
      if (holdProvider) { releaseProvider = respond; holdProvider(); }
      else respond();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  providerAddress = `http://127.0.0.1:${address.port}/v1`;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
}, 90_000);
afterAll(async () => {
  await environment?.close();
  if (server) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
}, 30_000);

it('generates a roadmap from confirmed performances and exposes only a validated proposal', async () => {
  const baseUrl = environment.baseUrl!;
  const client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'roadmap@example.test', password: 'a-long-test-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await client.configureModel({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  projectId = project.projectId;
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  const start = await authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/generate_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedPerformanceVersion: 1 }) });
  expect(start.status).toBe(202);
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(project.projectId);
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(200); snapshot = await client.getProject(project.projectId); }
  expect(snapshot).toMatchObject({ roadmap: { status: 'proposed', proposal: { concepts: [{ id: 'joins' }], targets: [{ id: 't1', requiredLevel: 2 }, { id: 't2', requiredLevel: 3 }, { id: 't3', requiredLevel: 3 }] } } });
  expect(providerInput).toContain('Scrivere query');
}, 90_000);

it('commits an explicit approval once and recovers it from the public snapshot and history', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const command = { commandId: newCommandId(), expectedVersion: before.roadmap!.version };
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    const controller = new AbortController();
    const interrupted = authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/approve_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command), signal: controller.signal }).catch(() => null);
    await delay(300);
    controller.abort();
    await interrupted;
    await blocker.query('ROLLBACK');
  } finally { blocker.release(); await pool.end(); }
  const [first, repeated] = await Promise.all([client.approveRoadmap(projectId, command), client.approveRoadmap(projectId, command)]);
  expect(repeated).toEqual(first);
  const restored = await client.getProject(projectId);
  expect(restored.roadmap).toMatchObject({ status: 'approved', version: command.expectedVersion });
  expect(restored.roadmap?.approvedAt).toBeTruthy();
  const history = await client.getProjectEventHistory(projectId);
  expect(history.events.filter((event) => event.type === 'roadmap_approved')).toHaveLength(1);
  await environment.restart();
  const reconnected = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  expect(await reconnected.approveRoadmap(projectId, command)).toEqual(first);
  expect((await reconnected.getProject(projectId)).roadmap).toMatchObject({ status: 'approved', version: command.expectedVersion });
}, 120_000);

it('rejects direct performance changes after roadmap approval', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_performances`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: newCommandId(), expectedVersion: before.performances!.version, performances: [{ id: performanceId, statement: 'Modificata' }] }),
  });
  expect(response.status).toBe(409);
  const after = await client.getProject(projectId);
  expect(after.performances?.confirmed).toEqual(before.performances?.confirmed);
  expect(after.roadmap).toEqual(before.roadmap);
});

it('uses finite corrections and one new cycle, then refuses a blocking proposal', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL ripartenza', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  invalidResponses = 4;
  providerCalls = 0;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await client.getProject(project.projectId);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(providerCalls).toBe(5);
  expect(providerInput).toContain('acyclicity');
  invalidResponses = 8;
  providerCalls = 0;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1, expectedRoadmapVersion: snapshot.roadmap!.version, modification: 'Rivedi i prerequisiti' });
  snapshot = await client.getProject(project.projectId);
  const deadline2 = Date.now() + 45_000;
  while (Date.now() < deadline2 && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap).toMatchObject({ status: 'failed', proposal: null });
  expect(providerCalls).toBe(8);
  expect(providerInput).toContain('Rivedi i prerequisiti');
  expect(providerInput).toContain('previousProposal');
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/commands/approve_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version }) });
  expect(response.status).toBe(409);
}, 120_000);

it('keeps a live provider invocation when another worker starts', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL worker concorrenti', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  providerCalls = 0;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  await environment.startWorker();
  await delay(3_000);
  holdProvider = null;
  releaseProvider?.();
  releaseProvider = null;
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(project.projectId);
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(providerCalls).toBe(1);
}, 120_000);

it('recovers a delivered roadmap job interrupted while waiting for a slot', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL slot interrotto', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    for (let slot = 1; slot <= 4; slot++) await blocker.query('SELECT pg_advisory_lock($1, $2)', [1296389185, slot]);
    await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const deadline = Date.now() + 30_000;
    let waiting = false;
    while (Date.now() < deadline && !waiting) {
      const result = await pool.query(`SELECT 1 FROM worker_executions WHERE project_id = $1 AND work_type = 'generate_roadmap' AND started_at IS NULL AND completed_at IS NULL`, [project.projectId]);
      waiting = result.rowCount === 1;
      if (!waiting) await delay(100);
    }
    expect(waiting).toBe(true);
    await environment.killWorkers();
  } finally {
    await blocker.query('SELECT pg_advisory_unlock_all()');
    blocker.release();
    await pool.end();
  }
  await environment.startWorker();
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(project.projectId);
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap?.status).toBe('proposed');
}, 120_000);

it('reuses an output stored before a worker crash without another provider call', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL ripresa', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  providerCalls = 0;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [project.projectId]);
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
    await delay(2_000);
    await environment.killWorkers();
    await blocker.query('ROLLBACK');
  } finally { blocker.release(); await pool.end(); }
  await environment.startWorker();
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(project.projectId);
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(providerCalls).toBe(1);
}, 120_000);

it('does not allow a superseded generation or approval to replace the current proposal', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL concorrenza', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  const releaseOld = releaseProvider;
  holdProvider = null;
  releaseProvider = null;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await client.getProject(project.projectId);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap).toMatchObject({ version: 2, status: 'proposed' });
  releaseOld?.();
  await delay(1_000);
  expect((await client.getProject(project.projectId)).roadmap).toMatchObject({ version: 2, status: 'proposed' });
  const stale = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/commands/approve_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedVersion: 1 }) });
  expect(stale.status).toBe(409);
}, 120_000);

it('exposes remaining light warnings and explicitly accepts them on approval', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL avvisi', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  warningResponses = 8;
  providerCalls = 0;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await client.getProject(project.projectId);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(providerCalls).toBe(8);
  expect(snapshot.roadmap).toMatchObject({ status: 'proposed', issues: expect.arrayContaining([expect.objectContaining({ code: 'performance_without_required_concepts', severity: 'warning' })]) });
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
  expect((await client.getProject(project.projectId)).roadmap).toMatchObject({ status: 'approved', issues: expect.arrayContaining([expect.objectContaining({ code: 'performance_without_required_concepts' })]) });
}, 120_000);

it('counts an interrupted send after worker redelivery rather than resetting its cycle', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL interruzione', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  providerCalls = 0;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  await environment.killWorkers();
  holdProvider = null;
  releaseProvider = null;
  invalidResponses = 3;
  await environment.startWorker();
  let snapshot = await client.getProject(project.projectId);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(providerCalls).toBe(5);
}, 120_000);

it('reports a provider failure without presenting a usable roadmap', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL guasto', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  providerCalls = 0;
  providerFaults = 8;
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await client.getProject(project.projectId);
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') { await delay(100); snapshot = await client.getProject(project.projectId); }
  expect(snapshot.roadmap).toMatchObject({ status: 'failed', proposal: null });
  expect(providerCalls).toBe(8);
}, 120_000);

import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { applyTechnicalRetention, createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let cookie = '';
let providerAddress = '';
let providerFailed = false;
let requestBody = '';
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
    request.on('data', (chunk: Buffer) => { requestBody += chunk.toString('utf8'); });
    if (providerFailed) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'technical failure' } }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'propose_performances', arguments: JSON.stringify({ performances: ['Spiegare una join', 'Scrivere una query con join'], estimatedStartingPoint: 'Conosce SELECT' }) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":40,"completion_tokens":9,"total_tokens":49,"cost_usd":0.123}}\n\n');
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  providerAddress = `http://127.0.0.1:${address.port}/v1`;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
}, 90_000);
afterAll(async () => { await environment?.close(); if (server) await new Promise<void>((resolve) => server.close(() => resolve())); }, 30_000);

it('produces a concrete proposal from the two initial answers via the provider', async () => {
  const baseUrl = environment.baseUrl!;
  const client = new MentatClient({ baseUrl, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'proposal@example.test', password: 'a-long-test-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find(({ kind }) => kind === 'provider_endpoint')!;
  await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Joins', expectedCapabilities: 'Query data' } });
  // The project and proposal are processed by real independent worker processes.
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  const diagnostic = [{ question: 'Quale esperienza hai con SQL?', answer: 'Conosco SELECT.' }];
  const start = await authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/propose_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), diagnostic }) });
  expect(start.status).toBe(202);
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(project.projectId);
  while (Date.now() < deadline && !snapshot.performances?.proposed?.length && snapshot.performances?.proposalStatus !== 'failed') {
    await delay(200);
    snapshot = await client.getProject(project.projectId);
  }
  expect(snapshot, `${JSON.stringify(snapshot)}\n${environment.logs.split('\n').filter((line) => !line.includes(' GET /api/projects/')).join('\n')}`).toMatchObject({ performances: { proposed: [{ statement: 'Spiegare una join' }, { statement: 'Scrivere una query con join' }] } });
  expect(requestBody).toContain('Conosco SELECT.');
  expect(snapshot.performances).toMatchObject({ diagnostic, estimatedStartingPoint: 'Conosce SELECT' });
  expect(snapshot).not.toHaveProperty('evidence');
  expect(snapshot).not.toHaveProperty('milestones');
  expect(snapshot).not.toHaveProperty('roadmap');
  const history = await client.getProjectEventHistory(project.projectId, undefined, 100);
  expect(history.events.map(({ type }) => type)).toEqual(['project_creation_accepted', 'project_created', 'performance_proposal_accepted', 'performance_proposal_completed']);
  const costs = JSON.parse(await environment.runCli(['measurements', 'costs'])) as Record<string, unknown>;
  expect(costs).toMatchObject({ invocations: 1, spentUsd: 0.123, byProvenance: { provider_reported: { invocations: 1, usd: 0.123 } } });
  const confirmed = snapshot.performances?.proposed ?? [];
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: confirmed });
  providerFailed = true;
  await client.proposePerformances(project.projectId, { commandId: newCommandId(), diagnostic: [] });
  const failureDeadline = Date.now() + 30_000;
  do { await delay(200); snapshot = await client.getProject(project.projectId); } while (snapshot.performances?.proposalStatus !== 'failed' && Date.now() < failureDeadline);
  expect(snapshot.performances).toMatchObject({ proposalStatus: 'failed', confirmed });
  const failedCosts = JSON.parse(await environment.runCli(['measurements', 'costs'])) as { byProvenance: { unknown: { invocations: number; usd: number | null } } };
  expect(failedCosts.byProvenance.unknown.invocations).toBeGreaterThan(0);
  expect(failedCosts.byProvenance.unknown.usd).toBeNull();
  const database = createDatabase(environment.databaseUrl);
  try {
    const runs = await database.pool.query<{ work_id: string }>('SELECT work_id FROM performance_proposal_runs WHERE project_id = $1 ORDER BY started_at, work_id', [project.projectId]);
    const closed = runs.rows[0]!.work_id;
    const open = runs.rows[1]!.work_id;
    await database.pool.query('UPDATE performance_proposal_runs SET completed_at = NULL WHERE work_id = $1', [open]);
    await database.pool.query(`UPDATE provider_attempts SET completed_at = '2020-01-01', raw_output = '{"technical":"secret"}'::jsonb, error_message = 'secret' WHERE performance_proposal_work_id = ANY($1::uuid[])`, [[closed, open]]);
    const measurements = await environment.runCli(['measurements', 'costs']);
    await applyTechnicalRetention(database.pool, new Date('2026-01-01'));
    const attempts = await database.pool.query<{ performance_proposal_work_id: string; raw_output: unknown; error_message: string | null }>('SELECT performance_proposal_work_id, raw_output, error_message FROM provider_attempts WHERE performance_proposal_work_id = ANY($1::uuid[])', [[closed, open]]);
    expect(attempts.rows.filter((row) => row.performance_proposal_work_id === closed).every((row) => row.raw_output === null && row.error_message === null)).toBe(true);
    expect(attempts.rows.filter((row) => row.performance_proposal_work_id === open).every((row) => row.raw_output !== null && row.error_message === 'secret')).toBe(true);
    expect(await environment.runCli(['measurements', 'costs'])).toBe(measurements);
    expect((await client.getProject(project.projectId)).performances?.confirmed).toEqual(confirmed);
  } finally { await database.pool.end(); }
}, 90_000);

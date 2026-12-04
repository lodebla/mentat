import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { applyTechnicalRetention, createDatabase } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// R04 (proposal and learner selection of the performances) and R06 (search exclusion preference) share one environment. Tests that do
// not use the provider run first: the proposal test, last, counts the instance-wide provider invocations.
let environment: TestEnvironment;
let server: Server;
let providerAddress = '';
let providerFailed = false;
let requestBody = '';

interface Session { readonly fetch: typeof fetch; readonly client: MentatClient }

/** A client with its own cookie jar (one signed-in account). */
function session(): Session {
  let cookie = '';
  const authenticatedFetch: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
  return { fetch: authenticatedFetch, client: new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch }) };
}
let owner: Session;

/** Project creation runs in a separate worker process. */
async function waitReady(client: MentatClient, projectId: string): Promise<void> {
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000, interval: 100 }).toBe('ready');
}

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
  owner = session();
  await owner.client.bootstrap({ code: await createBootstrapCode(environment), email: 'proposal@example.test', password: 'a-long-test-password', birthYear: 1990 });
}, 90_000);
afterAll(async () => { await environment?.close(); if (server) await new Promise<void>((resolve) => server.close(() => resolve())); }, 30_000);

it('persists a learner selection independently of the proposal size and replays the command', async () => {
  const baseUrl = environment.baseUrl!;
  const { client, fetch: authenticatedFetch } = owner;
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Joins', expectedCapabilities: 'Query data' } });
  await waitReady(client, project.projectId);
  const command = { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: crypto.randomUUID(), statement: 'Scrivere una query' }] };
  const send = () => authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/confirm_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command) });
  const response = await send();
  expect(response.status).toBe(200);
  const receipt = await response.json();
  expect(await (await send()).json()).toEqual(receipt);
  const snapshot = await client.getProject(project.projectId);
  expect(snapshot).toMatchObject({ performances: { version: 1, confirmed: command.performances } });
  const stale = await authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/confirm_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, commandId: newCommandId() }) });
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: 'stale', currentVersion: 1 });
  const changed = Array.from({ length: 6 }, (_, index) => ({ id: crypto.randomUUID(), statement: `Obiettivo ${index + 1}` }));
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 1, performances: changed });
  expect(await client.getProject(project.projectId)).toMatchObject({ performances: { version: 2, confirmed: changed } });
  const facts = await client.getProjectEventHistory(project.projectId, undefined, 100);
  expect(facts.events.filter(({ type }) => type === 'performances_confirmed')).toHaveLength(2);
  const candidates = ['Analizzare una query', 'Ottimizzare una query'].map((statement) => ({
    commandId: newCommandId(), expectedVersion: 2, performances: [{ id: crypto.randomUUID(), statement }],
  }));
  const outcomes = await Promise.all(candidates.map((candidate) => client.confirmPerformances(project.projectId, candidate).then(
    (value) => ({ value, error: null }),
    (error: unknown) => ({ value: null, error }),
  )));
  expect(outcomes.filter(({ value }) => value !== null)).toHaveLength(1);
  expect(outcomes.filter(({ error }) => error !== null)[0]?.error).toMatchObject({ code: 'stale', status: 409 });
  const winner = outcomes.findIndex(({ value }) => value !== null);
  expect(await client.getProject(project.projectId)).toMatchObject({ performances: { version: 3, confirmed: candidates[winner]?.performances } });
}, 120_000);

describe('R06 search exclusion preference', () => {
  it('persists search exclusion as an idempotent public project fact', async () => {
    const { client, fetch: authenticatedFetch } = owner;
    const created = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'SQL', expectedCapabilities: 'Query' } });
    await waitReady(client, created.projectId);
    const command = { commandId: newCommandId(), excludeFromOtherProjectsSearch: true };
    const first = await client.setSearchExclusion(created.projectId, command);
    expect(await client.setSearchExclusion(created.projectId, command)).toEqual(first);
    const reused = await authenticatedFetch(`${environment.baseUrl}/api/projects/${created.projectId}/commands/set_search_exclusion`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...command, excludeFromOtherProjectsSearch: false }) });
    expect(reused.status).toBe(409);
    expect(await client.getProject(created.projectId)).toMatchObject({ excludeFromOtherProjectsSearch: true });
    const history = await client.getProjectEventHistory(created.projectId);
    expect(history.events.filter((event) => event.type === 'project_search_exclusion_changed')).toMatchObject([{ data: { excludeFromOtherProjectsSearch: true } }]);
  }, 120_000);

  it('keeps the preference in the later project-created event', async () => {
    // Earlier tests left no pending work (their projects are ready); the workers are down only while this test's project is pending.
    const { client } = owner;
    await environment.killWorkers();
    let projectId = '';
    try {
      ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Altro', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } }));
      await client.setSearchExclusion(projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    } finally {
      await environment.startWorker();
    }
    await waitReady(client, projectId);
    const history = await client.getProjectEventHistory(projectId);
    expect(history.events.filter((event) => event.type === 'project_created')).toMatchObject([{ data: { excludeFromOtherProjectsSearch: true } }]);
  }, 120_000);

  it('does not let another account change or read the preference of a project', async () => {
    const { client } = owner;
    const created = await client.createProject({ commandId: newCommandId(), topic: 'Privato', goal: { expectedKnowledge: 'Dati', expectedCapabilities: 'Usarli' } });
    await waitReady(client, created.projectId);
    await client.createAccount({ email: 'r06-other@example.test', password: 'another-long-password', birthYear: 1990 });
    const other = session().client;
    await other.login({ identifier: 'r06-other@example.test', password: 'another-long-password' });
    await expect(other.setSearchExclusion(created.projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true })).rejects.toMatchObject({ status: 404 });
    await expect(other.getProject(created.projectId)).rejects.toMatchObject({ status: 404 });
    await expect(other.getProjectEventHistory(created.projectId)).rejects.toMatchObject({ status: 404 });
    expect(await client.getProject(created.projectId)).toMatchObject({ excludeFromOtherProjectsSearch: false });
    const history = await client.getProjectEventHistory(created.projectId);
    expect(history.events.filter((event) => event.type === 'project_search_exclusion_changed')).toEqual([]);
  }, 120_000);
});

it('produces a concrete proposal from the two initial answers via the provider', async () => {
  const baseUrl = environment.baseUrl!;
  const { client, fetch: authenticatedFetch } = owner;
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpoint = credentials.find(({ kind }) => kind === 'provider_endpoint')!;
  await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: endpoint.credentialId, apiKeyCredentialId: null, parameters: {} });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Joins', expectedCapabilities: 'Query data' } });
  // The project and proposal are processed by real independent worker processes.
  await waitReady(client, project.projectId);
  const diagnostic = [{ question: 'Quale esperienza hai con SQL?', answer: 'Conosco SELECT.' }];
  const start = await authenticatedFetch(`${baseUrl}/api/projects/${project.projectId}/commands/propose_performances`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), diagnostic }) });
  expect(start.status).toBe(202);
  await expect.poll(async () => {
    const performances = (await client.getProject(project.projectId)).performances;
    return Boolean(performances?.proposed?.length) || performances?.proposalStatus === 'failed';
  }, { timeout: 90_000, interval: 200 }).toBe(true);
  let snapshot = await client.getProject(project.projectId);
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
  await expect.poll(async () => (await client.getProject(project.projectId)).performances?.proposalStatus, { timeout: 90_000, interval: 200 }).toBe('failed');
  snapshot = await client.getProject(project.projectId);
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
}, 240_000);

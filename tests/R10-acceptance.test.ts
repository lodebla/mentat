// R10 acceptance (orchestrator): a roadmap patch is confirmed all-or-nothing, once, and only then changes the active structure;
// a removed node is archived, and a performance change travels as a patch instead of changing the approved performances at once.
// The confirmation endpoint name and body follow the ticket ("commandId, identity of the proposal, expected roadmap version");
// the implementer may rename them if the contract chooses otherwise, keeping every assertion.
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let cookie = '';
let providerAddress = '';
let projectId = '';
let performanceId = '';
let nextPatch: unknown = null;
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
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const isPatch = body.includes('propose_roadmap_patch');
      const proposal = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scrivere una join', requiredLevel: 3 },
          { id: 't3', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 3 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: isPatch ? 'propose_roadmap_patch' : 'propose_roadmap', arguments: JSON.stringify(isPatch ? nextPatch : proposal) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  providerAddress = `http://127.0.0.1:${address.port}/v1`;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });

  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r10@example.test', password: 'a-long-test-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerAddress}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await client.configureModel({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  projectId = project.projectId;
  while ((await client.getProject(projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await post('generate_roadmap', { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await client.getProject(projectId);
  for (const deadline = Date.now() + 30_000; Date.now() < deadline && snapshot.roadmap?.status !== 'proposed'; snapshot = await client.getProject(projectId)) await delay(200);
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
}, 120_000);

afterAll(async () => {
  await environment?.close();
  if (server) {
    const { promise, resolve } = Promise.withResolvers<void>();
    server.close(() => resolve());
    await promise;
  }
}, 30_000);

function post(command: string, body: unknown) {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

async function proposePatch(client: MentatClient, operations: unknown[], request: string) {
  nextPatch = { operations };
  const before = await client.getProject(projectId);
  await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, ...(before.roadmapPatch ? { expectedPatchVersion: before.roadmapPatch.version } : {}), request });
  let current = await client.getProject(projectId);
  for (const deadline = Date.now() + 30_000; Date.now() < deadline && current.roadmapPatch?.status !== 'proposed'; current = await client.getProject(projectId)) await delay(200);
  expect(current.roadmapPatch?.status).toBe('proposed');
  return current;
}

it('applies the whole patch once, only on confirmation, and refuses a second or stale confirmation', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const proposed = await proposePatch(client, [
    { type: 'add_concept', concept: { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [
      { id: 's1', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
      { id: 's2', revision: '1', statement: 'Scrivere una sottoquery', requiredLevel: 3 },
      { id: 's3', revision: '1', statement: 'Scegliere una sottoquery', requiredLevel: 3 },
    ] },
    { type: 'add_prerequisite', conceptId: 'joins', prerequisiteId: 'subqueries' },
  ], 'Aggiungi le sottoquery prima delle join');
  const baseVersion = proposed.roadmap!.version;
  expect(proposed.roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins']);

  const confirmation = { commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: baseVersion, expectedPatchVersion: proposed.roadmapPatch!.version };
  const [first, repeated] = await Promise.all([post('confirm_roadmap_patch', confirmation), post('confirm_roadmap_patch', confirmation)]);
  expect(first.status).toBe(200);
  expect(await repeated.json()).toEqual(await first.json());

  const applied = await client.getProject(projectId);
  expect(applied.roadmap).toMatchObject({ status: 'approved', version: baseVersion + 1 });
  expect(applied.roadmap!.proposal!.concepts).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'subqueries' }),
    expect.objectContaining({ id: 'joins', prerequisiteIds: ['subqueries'] }),
  ]));
  expect(applied.roadmap!.proposal!.targets.map(({ id }) => id)).toEqual(expect.arrayContaining(['t1', 't2', 't3', 's1', 's2', 's3']));

  const again = await post('confirm_roadmap_patch', { ...confirmation, commandId: newCommandId() });
  expect(again.status).toBe(409);
  expect((await client.getProject(projectId)).roadmap!.version).toBe(baseVersion + 1);

  const history = await client.getProjectEventHistory(projectId);
  const appliedFacts = history.events.filter((event) => event.causedBy === confirmation.commandId);
  expect(appliedFacts.length).toBeGreaterThan(0);
  expect(JSON.stringify(appliedFacts)).toContain('subqueries');

  await environment.restart();
  const reconnected = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  expect((await reconnected.getProject(projectId)).roadmap).toEqual(applied.roadmap);
  const replayed = await post('confirm_roadmap_patch', confirmation);
  expect(replayed.status).toBe(200);
  expect((await reconnected.getProject(projectId)).roadmap!.version).toBe(baseVersion + 1);
}, 180_000);

it('archives a removed node and changes performances only through a confirmed patch', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const newPerformanceId = crypto.randomUUID();
  const proposed = await proposePatch(client, [
    { type: 'remove_concept', conceptId: 'subqueries' },
    { type: 'upsert_performance', performance: { id: newPerformanceId, description: 'Ottimizzare query lente', conceptIds: ['joins'] } },
  ], 'Togli le sottoquery e aggiungi l’ottimizzazione delle query');
  expect(proposed.performances!.confirmed.map(({ id }) => id)).not.toContain(newPerformanceId);
  expect(proposed.roadmap!.proposal!.concepts.map(({ id }) => id)).toContain('subqueries');

  const stale = await post('confirm_roadmap_patch', { commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version - 1, expectedPatchVersion: proposed.roadmapPatch!.version });
  expect(stale.status).toBe(409);
  expect((await client.getProject(projectId)).roadmap).toEqual(proposed.roadmap);

  const confirmed = await post('confirm_roadmap_patch', { commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version });
  expect(confirmed.status).toBe(200);
  const after = await client.getProject(projectId);
  expect(after.roadmap!.version).toBe(proposed.roadmap!.version + 1);
  expect(after.roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins']);
  expect(after.roadmap!.proposal!.concepts[0]!.prerequisiteIds).toEqual([]);
  // «Archiviati»: the removed node stays readable with its targets.
  expect(after.roadmap!.proposal).toMatchObject({ archivedConcepts: [expect.objectContaining({ concept: expect.objectContaining({ id: 'subqueries' }), targetIds: ['s1', 's2', 's3'] })] });
  expect(after.performances!.confirmed.map(({ id }) => id)).toEqual(expect.arrayContaining([performanceId, newPerformanceId]));
}, 180_000);

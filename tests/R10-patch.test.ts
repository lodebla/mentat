// R10: confirming roadmap patches through the public API, with Postgres, web and worker; the provider is a controlled local server.
// A confirmation is applied all-or-nothing, once, and only then changes the active structure; a removed node is archived.
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let nextPatch: unknown = null;
let patchRequests: string[] = [];
const performanceId = crypto.randomUUID();
const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const base = {
  version: '1',
  concepts: [
    { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'windows', title: 'Finestre', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  ],
  targets: [
    { id: 'j1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 'j2', conceptId: 'joins', revision: '1', statement: 'Scrivere una join', requiredLevel: 3 },
    { id: 'j3', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 3 },
    { id: 'w1', conceptId: 'windows', revision: '1', statement: 'Spiegare una finestra', requiredLevel: 2 },
    { id: 'w2', conceptId: 'windows', revision: '1', statement: 'Scrivere una finestra', requiredLevel: 3 },
    { id: 'w3', conceptId: 'windows', revision: '1', statement: 'Scegliere una finestra', requiredLevel: 3 },
  ],
};

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const isPatch = body.includes('propose_roadmap_patch');
      if (isPatch) patchRequests.push(body);
      const output = isPatch ? nextPatch : { ...base, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'windows'] }] };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: isPatch ? 'propose_roadmap_patch' : 'propose_roadmap', arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"local-test-model","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'r10p@example.test', password: 'a-long-test-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  await client.configureModel({ role: 'roadmap_generator', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'local-test-model', endpointCredentialId: credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId, apiKeyCredentialId: null, parameters: {} });
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 120_000);

afterAll(async () => {
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 30_000);

async function until(projectId: string, ready: (snapshot: ProjectSnapshot) => boolean, message: string): Promise<ProjectSnapshot> {
  let snapshot = await client.getProject(projectId);
  for (const deadline = Date.now() + 90_000; Date.now() < deadline && !ready(snapshot); snapshot = await client.getProject(projectId)) await delay(100);
  if (!ready(snapshot)) throw new Error(`${message} ${JSON.stringify({ roadmap: snapshot.roadmap?.status, patch: snapshot.roadmapPatch })}`);
  return snapshot;
}

async function approvedProject(topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await until(project.projectId, (snapshot) => snapshot.status === 'ready', 'Project not ready.');
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await until(project.projectId, (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap not proposed.');
  await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  return project.projectId;
}

async function propose(projectId: string, operations: unknown[], request = 'Modifica la roadmap'): Promise<ProjectSnapshot> {
  nextPatch = { operations };
  const before = await client.getProject(projectId);
  await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, ...(before.roadmapPatch ? { expectedPatchVersion: before.roadmapPatch.version } : {}), request });
  return until(projectId, (snapshot) => snapshot.roadmapPatch?.version === (before.roadmapPatch?.version ?? 0) + 1 && snapshot.roadmapPatch.status !== 'pending', 'Patch not proposed.');
}

function confirmation(snapshot: ProjectSnapshot) {
  return { commandId: newCommandId(), workId: snapshot.roadmapPatch!.workId, expectedRoadmapVersion: snapshot.roadmap!.version, expectedPatchVersion: snapshot.roadmapPatch!.version };
}

function post(projectId: string, command: string, body: unknown) {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/${command}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

describe('R10: confirming a roadmap patch', () => {
  it('refuses a blocking resulting structure without applying anything, and keeps allowed warnings visible after a commit', async () => {
    const projectId = await approvedProject('Patch bloccante');
    const blocked = await propose(projectId, [{ type: 'add_prerequisite', conceptId: 'joins', prerequisiteId: 'windows' }], 'Crea un ciclo');
    expect(blocked.roadmapPatch).toMatchObject({ status: 'proposed', issues: expect.arrayContaining([expect.objectContaining({ code: 'cycle', severity: 'blocking' })]) });
    const refused = await post(projectId, 'confirm_roadmap_patch', confirmation(blocked));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ conflictType: 'roadmap_patch_blocked', issues: [expect.objectContaining({ code: 'cycle' })] });
    expect((await client.getProject(projectId)).roadmap).toEqual(blocked.roadmap);
    expect((await client.getProject(projectId)).roadmapPatch?.status).toBe('proposed');

    // A node no performance needs is only a warning: the commit goes through and the warning stays readable.
    const warned = await propose(projectId, [{ type: 'add_concept', concept: { id: 'extra', title: 'Indici', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [
      { id: 'x1', revision: '1', statement: 'Spiegare un indice', requiredLevel: 2 },
      { id: 'x2', revision: '1', statement: 'Creare un indice', requiredLevel: 3 },
      { id: 'x3', revision: '1', statement: 'Scegliere un indice', requiredLevel: 3 },
    ] }], 'Aggiungi gli indici');
    expect(warned.roadmapPatch!.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'unused_concept', severity: 'warning' })]));
    const confirmed = await client.confirmRoadmapPatch(projectId, confirmation(warned));
    expect(confirmed.status).toBe('completed');
    const after = await client.getProject(projectId);
    expect(after.roadmap).toMatchObject({ version: warned.roadmap!.version + 1, issues: expect.arrayContaining([expect.objectContaining({ code: 'unused_concept', severity: 'warning' })]) });
    expect(after.roadmapPatch).toMatchObject({ status: 'applied', appliedRoadmapVersion: warned.roadmap!.version + 1 });
  }, 180_000);

  it('applies once under concurrent confirmations with different commandIds, refuses a reused commandId and a stale patch version', async () => {
    const projectId = await approvedProject('Conferme concorrenti');
    const first = await propose(projectId, [{ type: 'remove_prerequisite', conceptId: 'windows', prerequisiteId: 'joins' }], 'Togli il prerequisito');
    const revised = await propose(projectId, [{ type: 'remove_prerequisite', conceptId: 'windows', prerequisiteId: 'joins' }], 'Rivedi la proposta');
    expect(revised.roadmapPatch).toMatchObject({ version: first.roadmapPatch!.version + 1, previousWorkId: first.roadmapPatch!.workId });
    // The earlier version of the proposal can no longer be confirmed.
    expect((await post(projectId, 'confirm_roadmap_patch', confirmation(first))).status).toBe(409);

    const a = confirmation(revised);
    const b = confirmation(revised);
    const responses = await Promise.all([post(projectId, 'confirm_roadmap_patch', a), post(projectId, 'confirm_roadmap_patch', b)]);
    expect(responses.map(({ status }) => status).sort()).toEqual([200, 409]);
    const after = await client.getProject(projectId);
    expect(after.roadmap!.version).toBe(revised.roadmap!.version + 1);
    expect(after.roadmap!.proposal!.concepts.find(({ id }) => id === 'windows')!.prerequisiteIds).toEqual([]);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'roadmap_patch_applied')).toHaveLength(1);

    // The commandId of the confirmation that was applied (either of the two) is the one that is kept, and cannot carry another request.
    const applied = responses[0]!.status === 200 ? a : b;
    const reused = await post(projectId, 'confirm_roadmap_patch', { ...applied, expectedRoadmapVersion: applied.expectedRoadmapVersion + 1 });
    expect(reused.status).toBe(409);
    expect(await reused.json()).toMatchObject({ error: 'command_id_reused' });
  }, 180_000);

  it('keeps target IDs across a split, gives a new revision «da riconfermare» while keeping the earlier revision in history', async () => {
    const projectId = await approvedProject('Revisioni');
    const proposed = await propose(projectId, [
      { type: 'split_concept', conceptId: 'joins', concepts: [
        { id: 'inner', title: 'Inner join', estimatedMinutes: 30, prerequisiteIds: [] },
        { id: 'outer', title: 'Outer join', estimatedMinutes: 30, prerequisiteIds: ['inner'] },
      ], targetAssignments: [{ targetId: 'j1', conceptId: 'inner' }, { targetId: 'j2', conceptId: 'outer' }, { targetId: 'j3', conceptId: 'outer' }] },
      { type: 'update_target', targetId: 'w1', change: { kind: 'same_objective', statement: 'Spiegare una funzione finestra', requiredLevel: 2 } },
    ], 'Dividi le join e precisa le finestre');
    expect(proposed.roadmapPatch?.status).toBe('proposed');
    await client.confirmRoadmapPatch(projectId, confirmation(proposed));
    const after = await client.getProject(projectId);
    const targets = after.roadmap!.proposal!.targets;
    expect(targets.filter(({ id }) => ['j1', 'j2', 'j3'].includes(id)).map(({ id, conceptId }) => [id, conceptId])).toEqual([['j1', 'inner'], ['j2', 'outer'], ['j3', 'outer']]);
    expect(targets.find(({ id }) => id === 'w1')).toMatchObject({ revision: '2', statement: 'Spiegare una funzione finestra' });
    expect(after.roadmap!.proposal!.targetRevisionHistory).toEqual([expect.objectContaining({ target: expect.objectContaining({ id: 'w1', revision: '1' }), supersededByRevision: '2' })]);
    expect(after.roadmapPatch!.effects).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'target_revision_created', targetId: 'w1', requiresReconfirmation: true, historicalEvidencePreserved: true })]));
    // The commit is a reorganization: it records no new learning evidence.
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const applied = history.events.find((event) => event.type === 'roadmap_patch_applied')!;
    expect(history.events.filter((event) => event.causedBy === applied.causedBy).map(({ type }) => type)).toEqual(['roadmap_patch_applied']);
  }, 180_000);

  it('turns a performance change into a patch that links the needed nodes, applied only on confirmation', async () => {
    const projectId = await approvedProject('Prestazioni');
    const before = await client.getProject(projectId);
    const added = crypto.randomUUID();
    nextPatch = { operations: [
      { type: 'add_concept', concept: { id: 'indexes', title: 'Indici', estimatedMinutes: 30, prerequisiteIds: ['joins'] }, targets: [
        { id: 'i1', revision: '1', statement: 'Spiegare un indice', requiredLevel: 2 },
        { id: 'i2', revision: '1', statement: 'Creare un indice', requiredLevel: 3 },
        { id: 'i3', revision: '1', statement: 'Scegliere un indice', requiredLevel: 3 },
      ] },
      { type: 'upsert_performance', performance: { id: added, description: 'Ottimizzare query lente', conceptIds: ['joins', 'indexes'] } },
    ] };
    patchRequests = [];
    const receipt = await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: before.performances!.version, performances: [...before.performances!.confirmed, { id: added, statement: 'Ottimizzare query lente' }] });
    expect(receipt.status).toBe('accepted');
    const proposed = await until(projectId, (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'Performance patch not proposed.');
    expect(patchRequests.join('')).toContain(added);
    expect(proposed.performances).toEqual(before.performances);
    expect(proposed.roadmap).toEqual(before.roadmap);
    expect(proposed.roadmapPatch!.effects).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'performance_changed', action: 'added', performanceId: added })]));

    await client.confirmRoadmapPatch(projectId, confirmation(proposed));
    const after = await client.getProject(projectId);
    expect(after.performances!.confirmed).toEqual([...before.performances!.confirmed, { id: added, statement: 'Ottimizzare query lente' }]);
    expect(after.performances!.version).toBe(before.performances!.version + 1);
    expect(after.roadmap!.proposal!.performances.find(({ id }) => id === added)).toMatchObject({ conceptIds: ['joins', 'indexes'] });
    expect(after.roadmap!.performanceVersion).toBe(after.performances!.version);

    // Removing the last performance that needs a node: shared nodes stay, the now-useless one is archived, not deleted.
    nextPatch = { operations: [{ type: 'remove_performance', performanceId: added }, { type: 'remove_concept', conceptId: 'indexes' }] };
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: after.performances!.version, performances: before.performances!.confirmed });
    const removal = await until(projectId, (snapshot) => snapshot.roadmapPatch?.version === after.roadmapPatch!.version + 1 && snapshot.roadmapPatch.status === 'proposed', 'Removal patch not proposed.');
    await client.confirmRoadmapPatch(projectId, confirmation(removal));
    const removed = await client.getProject(projectId);
    expect(removed.roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins', 'windows']);
    expect(removed.roadmap!.proposal!.archivedConcepts).toEqual([expect.objectContaining({ concept: expect.objectContaining({ id: 'indexes' }), targetIds: ['i1', 'i2', 'i3'] })]);
    expect(removed.performances!.confirmed).toEqual(before.performances!.confirmed);
  }, 180_000);

  it('refuses a performance patch that does not end with exactly the requested performances', async () => {
    const projectId = await approvedProject('Prestazioni diverse');
    const before = await client.getProject(projectId);
    const added = crypto.randomUUID();
    nextPatch = { operations: [{ type: 'upsert_performance', performance: { id: added, description: 'Un’altra prestazione', conceptIds: ['joins'] } }] };
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: before.performances!.version, performances: [...before.performances!.confirmed, { id: added, statement: 'Ottimizzare query lente' }] });
    const proposed = await until(projectId, (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'Patch not proposed.');
    expect(proposed.roadmapPatch!.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'performance_mismatch', severity: 'blocking' })]));
    const refused = await post(projectId, 'confirm_roadmap_patch', confirmation(proposed));
    expect(refused.status).toBe(409);
    expect((await client.getProject(projectId)).performances).toEqual(before.performances);

    // An ordinary revision of the same proposal keeps the selection the learner asked for: the mismatch stays blocking.
    const revised = await propose(projectId, [{ type: 'upsert_performance', performance: { id: added, description: 'Un’altra prestazione', conceptIds: ['joins', 'windows'] } }], 'Collega anche le finestre');
    expect(revised.roadmapPatch!.issues).toEqual(expect.arrayContaining([expect.objectContaining({ code: 'performance_mismatch', severity: 'blocking' })]));
    expect((await post(projectId, 'confirm_roadmap_patch', confirmation(revised))).status).toBe(409);
    expect((await client.getProject(projectId)).performances).toEqual(before.performances);

    // A revision that respects the selection can be confirmed and applies exactly the requested performances.
    const fixed = await propose(projectId, [{ type: 'upsert_performance', performance: { id: added, description: 'Ottimizzare query lente', conceptIds: ['joins'] } }], 'Usa il testo che ho scelto');
    expect(fixed.roadmapPatch!.issues.filter(({ severity }) => severity === 'blocking')).toEqual([]);
    await client.confirmRoadmapPatch(projectId, confirmation(fixed));
    expect((await client.getProject(projectId)).performances!.confirmed).toEqual([...before.performances!.confirmed, { id: added, statement: 'Ottimizzare query lente' }]);
  }, 180_000);

  it('applies a confirmation once even when repeated, replayed after a restart or stale, and archives a removed prerequisite node', async () => {
    const projectId = await approvedProject('Conferma ripetuta');
    const proposed = await propose(projectId, [
      { type: 'add_concept', concept: { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [
        { id: 's1', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
        { id: 's2', revision: '1', statement: 'Scrivere una sottoquery', requiredLevel: 3 },
        { id: 's3', revision: '1', statement: 'Scegliere una sottoquery', requiredLevel: 3 },
      ] },
      { type: 'add_prerequisite', conceptId: 'joins', prerequisiteId: 'subqueries' },
    ], 'Aggiungi le sottoquery prima delle join');
    const baseVersion = proposed.roadmap!.version;
    expect(proposed.roadmapPatch?.status).toBe('proposed');
    expect(proposed.roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins', 'windows']);

    // The same confirmation sent twice at once is one command: both answers are the same.
    const confirmed = confirmation(proposed);
    const [first, repeated] = await Promise.all([post(projectId, 'confirm_roadmap_patch', confirmed), post(projectId, 'confirm_roadmap_patch', confirmed)]);
    expect(first.status).toBe(200);
    expect(await repeated.json()).toEqual(await first.json());
    const applied = await client.getProject(projectId);
    expect(applied.roadmap).toMatchObject({ status: 'approved', version: baseVersion + 1 });
    expect(applied.roadmap!.proposal!.concepts).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'subqueries' }),
      expect.objectContaining({ id: 'joins', prerequisiteIds: ['subqueries'] }),
    ]));
    expect(applied.roadmap!.proposal!.targets.map(({ id }) => id)).toEqual(expect.arrayContaining(['j1', 'j2', 'j3', 's1', 's2', 's3']));
    const appliedFacts = (await client.getProjectEventHistory(projectId)).events.filter((event) => event.causedBy === confirmed.commandId);
    expect(appliedFacts.length).toBeGreaterThan(0);
    expect(JSON.stringify(appliedFacts)).toContain('subqueries');

    // An applied proposal cannot be confirmed again with another command.
    expect((await post(projectId, 'confirm_roadmap_patch', { ...confirmed, commandId: newCommandId() })).status).toBe(409);
    expect((await client.getProject(projectId)).roadmap!.version).toBe(baseVersion + 1);

    // After a restart the same command is answered again without being applied a second time.
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    expect((await client.getProject(projectId)).roadmap).toEqual(applied.roadmap);
    expect((await post(projectId, 'confirm_roadmap_patch', confirmed)).status).toBe(200);
    expect((await client.getProject(projectId)).roadmap!.version).toBe(baseVersion + 1);

    // Removing the node archives it with its targets and drops it from the prerequisites; a performance added by the same patch
    // becomes confirmed only with the patch.
    const newPerformanceId = crypto.randomUUID();
    const removal = await propose(projectId, [
      { type: 'remove_concept', conceptId: 'subqueries' },
      { type: 'upsert_performance', performance: { id: newPerformanceId, description: 'Ottimizzare query lente', conceptIds: ['joins'] } },
    ], 'Togli le sottoquery e aggiungi l’ottimizzazione delle query');
    expect(removal.roadmapPatch?.status).toBe('proposed');
    expect(removal.performances!.confirmed.map(({ id }) => id)).not.toContain(newPerformanceId);
    expect(removal.roadmap!.proposal!.concepts.map(({ id }) => id)).toContain('subqueries');
    // A confirmation against an older roadmap version (the one before the first patch was applied) changes nothing.
    const stale = await post(projectId, 'confirm_roadmap_patch', { ...confirmation(removal), expectedRoadmapVersion: removal.roadmap!.version - 1 });
    expect(stale.status).toBe(409);
    expect((await client.getProject(projectId)).roadmap).toEqual(removal.roadmap);
    expect((await post(projectId, 'confirm_roadmap_patch', confirmation(removal))).status).toBe(200);
    const removed = await client.getProject(projectId);
    expect(removed.roadmap!.version).toBe(removal.roadmap!.version + 1);
    expect(removed.roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins', 'windows']);
    expect(removed.roadmap!.proposal!.concepts.find(({ id }) => id === 'joins')!.prerequisiteIds).toEqual([]);
    expect(removed.roadmap!.proposal!.archivedConcepts).toEqual([expect.objectContaining({ concept: expect.objectContaining({ id: 'subqueries' }), targetIds: ['s1', 's2', 's3'] })]);
    expect(removed.performances!.confirmed.map(({ id }) => id)).toEqual(expect.arrayContaining([performanceId, newPerformanceId]));
  }, 240_000);
});

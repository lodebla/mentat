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
let invalidPatchResponses = 0;
let providerFaults = 0;
let providerCalls = 0;
let chainedRoadmap = false;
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
    let requestBody = '';
    request.on('data', (chunk: Buffer) => { requestBody += chunk.toString('utf8'); providerInput += chunk.toString('utf8'); });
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
        concepts: [
          { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: invalid ? ['joins'] : [] },
          ...(chainedRoadmap ? [
            { id: 'advanced', title: 'Join avanzate', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
            { id: 'expert', title: 'Join esperte', estimatedMinutes: 30, prerequisiteIds: ['advanced'] },
          ] : []),
        ],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scrivere una join', requiredLevel: 3 },
          { id: 't3', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 3 },
          ...(chainedRoadmap ? ['advanced', 'expert'].flatMap((conceptId) => [1, 2, 3].map((n) => ({
            id: `${conceptId}-${n}`, conceptId, revision: '1', statement: `Obiettivo ${conceptId} ${n}`, requiredLevel: 2,
          }))) : []),
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: warning ? [] : [chainedRoadmap ? 'expert' : 'joins'] }],
      };
      const patch = {
        operations: [
          { type: 'add_concept', concept: { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] }, targets: [
            { id: 's1', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
            { id: 's2', revision: '1', statement: 'Scrivere una sottoquery', requiredLevel: 3 },
            { id: 's3', revision: '1', statement: 'Scegliere una sottoquery', requiredLevel: 3 },
          ] },
          { type: 'add_prerequisite', conceptId: 'joins', prerequisiteId: 'subqueries' },
        ],
      };
      const isPatch = requestBody.includes('propose_roadmap_patch');
      const patchOutput = isPatch && invalidPatchResponses > 0 ? { operations: [{ type: 'add_prerequisite', conceptId: 'joins', prerequisiteId: 'joins' }] } : patch;
      if (isPatch && invalidPatchResponses > 0) invalidPatchResponses -= 1;
      const respond = () => {
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'local-test-model', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: isPatch ? 'propose_roadmap_patch' : 'propose_roadmap', arguments: JSON.stringify(isPatch ? patchOutput : proposal) } }] }, finish_reason: null }] })}\n\n`);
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

it('accepts a structural change after approval without changing the active roadmap', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const command = { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Aggiungi un nodo sulle sottoquery' };
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/request_roadmap_patch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(command),
  });
  expect(response.status).toBe(202);
  const after = await client.getProject(projectId);
  expect(after.roadmap).toEqual(before.roadmap);
  const deadline = Date.now() + 30_000;
  let current = await client.getProject(projectId);
  while (Date.now() < deadline && current.roadmapPatch?.status === 'pending') { await delay(200); current = await client.getProject(projectId); }
  expect(current.roadmapPatch).toMatchObject({ baseVersion: command.expectedRoadmapVersion, status: 'proposed', operations: [{ type: 'add_concept' }, { type: 'add_prerequisite' }], effects: [{ type: 'concept_added' }, { type: 'prerequisite_changed' }], preview: { concepts: expect.arrayContaining([expect.objectContaining({ id: 'subqueries' })]) } });
  expect(current.roadmap).toEqual(before.roadmap);
  const revision = { commandId: newCommandId(), expectedRoadmapVersion: command.expectedRoadmapVersion, expectedPatchVersion: current.roadmapPatch!.version, request: 'Aggiungi più esempi' };
  const revised = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/request_roadmap_patch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revision) });
  expect(revised.status).toBe(202);
  const restored = await client.getProject(projectId);
  expect(restored.roadmapPatch).toMatchObject({ version: 2, previousWorkId: current.roadmapPatch!.workId, baseVersion: command.expectedRoadmapVersion });
  expect(restored.roadmap).toEqual(before.roadmap);
  const replay = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/request_roadmap_patch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(revision) });
  expect(await replay.json()).toEqual(await revised.json());
  const stale = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/request_roadmap_patch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...revision, commandId: newCommandId(), expectedPatchVersion: 1 }) });
  expect(stale.status).toBe(409);
  let settled = await client.getProject(projectId);
  while (Date.now() < deadline && settled.roadmapPatch?.status === 'pending') { await delay(200); settled = await client.getProject(projectId); }
  expect(settled.roadmapPatch).toMatchObject({ version: 2, status: 'proposed', previousWorkId: current.roadmapPatch!.workId });
  const history = await client.getProjectEventHistory(projectId);
  expect(history.events.filter((event) => event.type === 'roadmap_patch_requested')).toHaveLength(2);
  expect(history.events.filter((event) => event.type === 'roadmap_patch_proposed')).toHaveLength(2);
  const proposalFact = history.events.find((event) => event.type === 'roadmap_patch_proposed' && event.causedBy === revision.commandId);
  expect(proposalFact).toMatchObject({
    occurredAt: expect.any(String), recordedAt: expect.any(String),
    refs: { projectId, workId: settled.roadmapPatch!.workId },
    data: { roadmapPatch: { version: 2, baseVersion: command.expectedRoadmapVersion, previousWorkId: current.roadmapPatch!.workId, createdAt: expect.any(String), completedAt: expect.any(String), operations: settled.roadmapPatch!.operations, effects: settled.roadmapPatch!.effects, issues: settled.roadmapPatch!.issues } },
  });
  await environment.restart();
  const reconnected = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  expect((await reconnected.getProject(projectId)).roadmapPatch).toEqual(settled.roadmapPatch);
}, 90_000);

it('keeps a newer patch current when an older provider result arrives late', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const held = Promise.withResolvers<void>();
  holdProvider = () => held.resolve();
  const send = (request: string, expectedPatchVersion: number) => authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/request_roadmap_patch`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, expectedPatchVersion, request }),
  });
  try {
    expect((await send('Prima proposta', 2)).status).toBe(202);
    await held.promise;
    holdProvider = null;
    expect((await send('Proposta più recente', 3)).status).toBe(202);
    const deadline = Date.now() + 30_000;
    let latest = await client.getProject(projectId);
    while (Date.now() < deadline && latest.roadmapPatch?.status === 'pending') { await delay(200); latest = await client.getProject(projectId); }
    expect(latest.roadmapPatch).toMatchObject({ version: 4, status: 'proposed', request: 'Proposta più recente' });
    releaseProvider?.();
    releaseProvider = null;
    await delay(1000);
    expect((await client.getProject(projectId)).roadmapPatch).toEqual(latest.roadmapPatch);
    expect((await client.getProject(projectId)).roadmap).toEqual(before.roadmap);
  } finally {
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
  }
}, 90_000);

it('shows deterministic blocking issues after finite corrections instead of declaring the patch valid', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  invalidPatchResponses = 8;
  const calls = providerCalls;
  const response = await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, expectedPatchVersion: before.roadmapPatch!.version, request: 'Cambia il percorso' });
  expect(response.status).toBe('accepted');
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(projectId);
  while (Date.now() < deadline && snapshot.roadmapPatch?.status === 'pending') { await delay(200); snapshot = await client.getProject(projectId); }
  expect(snapshot.roadmapPatch).toMatchObject({ status: 'proposed', issues: expect.arrayContaining([expect.objectContaining({ severity: 'blocking' })]) });
  expect(snapshot.roadmap).toEqual(before.roadmap);
  expect(providerCalls - calls).toBe(8);
}, 90_000);

it('recovers a received patch after worker interruption without invoking the provider again', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  const calls = providerCalls;
  await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, expectedPatchVersion: before.roadmapPatch!.version, request: 'Rivedi la patch' });
  await arrived.promise;
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
    await delay(2000);
    await environment.killWorkers();
    await blocker.query('ROLLBACK');
  } finally {
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
    blocker.release();
    await pool.end();
  }
  await environment.startWorker();
  const deadline = Date.now() + 30_000;
  let snapshot = await client.getProject(projectId);
  while (Date.now() < deadline && snapshot.roadmapPatch?.status === 'pending') { await delay(100); snapshot = await client.getProject(projectId); }
  expect(snapshot.roadmapPatch).toMatchObject({ status: 'proposed', request: 'Rivedi la patch' });
  expect(snapshot.roadmap).toEqual(before.roadmap);
  expect(providerCalls - calls).toBe(1);
}, 120_000);

it('opens an approved starting node through the shared focus command and exposes the grant', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/activate_session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'joins', access: 'recommendation' }),
  });
  expect(response.status).toBe(200);
  const snapshot = await client.getProject(projectId);
  expect(snapshot.focus).toMatchObject({
    activationVersion: before.focus.activationVersion + 1,
    access: [{ conceptId: 'joins', mode: 'standard' }],
  });
}, 90_000);

it('erases evidence references from learning concessions without removing unrelated learning', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const pool = createDatabase(environment.databaseUrl).pool;
  try {
    const firstSessionId = (await client.getProject(projectId)).focus.activeSessionId!;
    async function answer(sessionId: string, targetId: string) {
      const exerciseId = crypto.randomUUID();
      const item = {
        itemId: `${targetId}-choice`, knowledgeTarget: targetId, targetRevision: 1, memoryMeasurement: 'none',
        difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quale risposta è corretta?',
        options: [{ id: `correct-${targetId}`, text: 'Corretta', correct: true }, { id: `wrong-${targetId}`, text: 'Errata', correct: false }],
        estimatedDurationSeconds: 20, version: 1, status: 'validated',
      };
      await pool.query(
        `INSERT INTO exercise_administrations (id, account_id, project_id, session_id, item, target_id, target_revision, shown_at)
         SELECT $1, account_id, id, $2, $3::jsonb, $4, 1, now() FROM projects WHERE id = $5`,
        [exerciseId, sessionId, JSON.stringify(item), targetId, projectId],
      );
      await client.submitExerciseAnswer(projectId, {
        commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: [`correct-${targetId}`] } },
      });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      const deadline = Date.now() + 30_000;
      let exercise = await client.getExercise(projectId, exerciseId);
      while (Date.now() < deadline && exercise.phase === 'evaluating') {
        await delay(100);
        exercise = await client.getExercise(projectId, exerciseId);
      }
      if (exercise.phase !== 'evaluated') throw new Error(`Evaluation did not complete: ${exercise.phase}`);
      return exercise.evidence.evidenceId;
    }
    const erasedEvidence = await answer(firstSessionId, 't1');
    const switched = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'joins',
    });
    const otherEvidence = await answer(switched.refs.sessionId!, 't2');
    await client.setSearchExclusion(projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    const before = JSON.stringify((await pool.query('SELECT fact FROM learning_concessions WHERE project_id = $1', [projectId])).rows);
    expect(before).toContain(erasedEvidence);
    expect(before).toContain(otherEvidence);
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).toContain('correct-t1');
    expect(await environment.runCli(['erase', '--session', firstSessionId])).toBe('Session erased.');
    const facts = JSON.stringify((await pool.query('SELECT fact FROM learning_concessions WHERE project_id = $1', [projectId])).rows);
    expect(facts).not.toContain(erasedEvidence);
    expect(facts).toContain(otherEvidence);
    expect(facts).toContain('supporto cancellato su richiesta');
    expect(facts).toContain('"supportDeleted":true');
    const publicViews = JSON.stringify([await client.getProject(projectId), await client.getProjectEventHistory(projectId, undefined, 100)]);
    expect(publicViews).not.toContain(erasedEvidence);
    expect(publicViews).not.toContain('correct-t1');
    expect(publicViews).toContain('correct-t2');
  } finally {
    await pool.end();
  }
}, 120_000);

it('requires a voluntary request for an unrecommended node and preserves its reason across a focus race', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Percorso SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  while ((await client.getProject(project.projectId)).status !== 'ready') await delay(100);
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  chainedRoadmap = true;
  try {
    await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    let snapshot = await client.getProject(project.projectId);
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && snapshot.roadmap?.status !== 'proposed' && snapshot.roadmap?.status !== 'failed') {
      await delay(100);
      snapshot = await client.getProject(project.projectId);
    }
    expect(snapshot.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
  } finally {
    chainedRoadmap = false;
  }
  const initial = await client.getProject(project.projectId);
  expect(initial.focus.availability).toContainEqual(expect.objectContaining({
    conceptId: 'advanced', availability: 'locked', isOpen: false,
    prerequisites: [expect.objectContaining({ conceptId: 'joins', targetCount: 3, attemptedTargetCount: 0, learnedTargetCount: 0, requiredLearnedTargetCount: 2 })],
  }));
  await expect(client.activateSession(project.projectId, {
    commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'recommendation',
  })).rejects.toMatchObject({ status: 409, code: 'conflict' });
  const command = { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'learner_request' as const };
  const receipt = await client.activateSession(project.projectId, command);
  const opened = await client.getProject(project.projectId);
  expect(opened.focus.availability).toContainEqual(expect.objectContaining({ conceptId: 'advanced', availability: 'available_relaxed', isOpen: true }));
  expect(opened.focus.availability).toContainEqual(expect.objectContaining({ conceptId: 'expert', availability: 'locked', isOpen: false }));
  expect(opened.focus.access).toContainEqual(expect.objectContaining({
    conceptId: 'advanced', mode: 'relaxed', requestId: command.commandId,
    reasons: [expect.objectContaining({ prerequisiteId: 'joins', reason: 'learner_request', targetCount: 3, attemptedTargetCount: 0, learnedTargetCount: 0, requiredLearnedTargetCount: 2 })],
  }));
  const controller = new AbortController();
  try {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${project.projectId}/events?after=${initial.asOfSeq}&protocol=1`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    while (!stream.includes('event: session_switched')) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error('The project event stream ended before the activation.');
      stream += decoder.decode(chunk.value, { stream: true });
    }
    expect(stream).toContain('"reason":"learner_request"');
    expect(stream).toContain('"activationVersion":1');
  } finally {
    controller.abort();
  }
  const history = await client.getProjectEventHistory(project.projectId);
  expect(history.events).toContainEqual(expect.objectContaining({ type: 'session_switched', seq: receipt.seq, data: expect.objectContaining({ access: opened.focus.access }) }));
  const outcomes = await Promise.allSettled([
    client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'joins' }),
    client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'expert', access: 'learner_request' }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 409, code: 'stale' }) })]);
  expect((await client.getProject(project.projectId)).focus.activationVersion).toBe(2);
}, 120_000);
// R10: after approval a performance change no longer edits the approved performances; it becomes a roadmap patch proposal.
it('turns direct performance changes after roadmap approval into a patch proposal, changing nothing now', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/commands/confirm_performances`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ commandId: newCommandId(), expectedVersion: before.performances!.version, performances: [{ id: performanceId, statement: 'Modificata' }] }),
  });
  expect(response.status).toBe(202);
  const accepted = await client.getProject(projectId);
  expect(accepted.roadmapPatch).toMatchObject({ baseVersion: before.roadmap!.version, request: expect.stringContaining('«Modificata»') });
  expect(accepted.performances?.confirmed).toEqual(before.performances?.confirmed);
  expect(accepted.roadmap).toEqual(before.roadmap);
  // Let the patch work finish so it does not share the provider with the next test.
  let after = accepted;
  for (const deadline = Date.now() + 30_000; Date.now() < deadline && after.roadmapPatch?.status === 'pending'; after = await client.getProject(projectId)) await delay(100);
  expect(after.roadmapPatch?.status).not.toBe('pending');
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

it('removes learning concessions when the whole project is erased', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const pool = createDatabase(environment.databaseUrl).pool;
  try {
    expect(Number((await pool.query('SELECT count(*) AS count FROM learning_concessions WHERE project_id = $1', [projectId])).rows[0].count)).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--project', projectId])).toBe('Project erased.');
    expect(Number((await pool.query('SELECT count(*) AS count FROM learning_concessions WHERE project_id = $1', [projectId])).rows[0].count)).toBe(0);
    await expect(client.getProject(projectId)).rejects.toMatchObject({ status: 404 });
  } finally {
    await pool.end();
  }
}, 90_000);

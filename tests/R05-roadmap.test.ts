import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool } from 'pg';
import { createDatabase } from '../packages/db/src/index';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let cookie = '';
let providerAddress = '';
let providerInput = '';
/** Every request body the fake provider received; tests count their own requests by a sentinel (performance id, patch request). */
const providerRequests: string[] = [];
let performanceId = '';
let projectId = '';
let invalidResponses = 0;
let warningResponses = 0;
let invalidPatchResponses = 0;
let providerFaults = 0;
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
const callsWith = (sentinel: string) => providerRequests.filter((body) => body.includes(sentinel)).length;

/** Polls the project until `done` holds (worker jobs: generous deadline), and returns the last snapshot read. */
async function until(client: MentatClient, id: string, done: (snapshot: ProjectSnapshot) => boolean, timeout = 120_000): Promise<ProjectSnapshot> {
  const deadline = Date.now() + timeout;
  let snapshot = await client.getProject(id);
  while (!done(snapshot) && Date.now() < deadline) { await delay(100); snapshot = await client.getProject(id); }
  return snapshot;
}
const settledRoadmap = (snapshot: ProjectSnapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed';
const settledPatch = (snapshot: ProjectSnapshot) => snapshot.roadmapPatch?.status !== 'pending';

/** A new project with one confirmed performance (its id also becomes the one the fake provider answers with). */
async function projectWithPerformance(client: MentatClient, topic: string): Promise<string> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 90_000, interval: 100 }).toBe('ready');
  performanceId = crypto.randomUUID();
  await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  return project.projectId;
}

/** A request is waiting for the project row lock the test holds (the route, or the worker's final commit). */
async function projectLockAwaited(pool: Pool): Promise<boolean> {
  const result = await pool.query<{ waiting: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'
       AND query LIKE 'SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE%') AS waiting`,
  );
  return result.rows[0]?.waiting ?? false;
}

/** The worker stored the provider output of the project's open roadmap work and waits for the project row lock to commit it. */
async function waitForBlockedCommit(pool: Pool, id: string): Promise<void> {
  await expect.poll(async () => {
    const stored = await pool.query(
      `SELECT 1 FROM provider_attempts a JOIN roadmap_generation_runs r ON r.work_id = a.roadmap_generation_work_id
       WHERE r.project_id = $1 AND r.completed_at IS NULL AND a.attempt_class = 'received'`, [id]);
    return Boolean(stored.rowCount) && await projectLockAwaited(pool);
  }, { timeout: 60_000, interval: 100 }).toBe(true);
}

/** Every worker execution of the project's roadmap work (proposals and patches) has ended. */
async function waitForRoadmapWorkIdle(id: string): Promise<void> {
  const pool = createDatabase(environment.databaseUrl).pool;
  try {
    await expect.poll(async () => (await pool.query<{ open: number }>(
      `SELECT count(*)::int AS open FROM worker_executions e JOIN roadmap_generation_runs r ON r.work_id = e.work_id
       WHERE r.project_id = $1 AND e.completed_at IS NULL`, [id])).rows[0]?.open, { timeout: 60_000, interval: 100 }).toBe(0);
  } finally { await pool.end(); }
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let requestBody = '';
    request.on('data', (chunk: Buffer) => { requestBody += chunk.toString('utf8'); providerInput += chunk.toString('utf8'); });
    request.on('end', () => {
      providerRequests.push(requestBody);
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
// A failed test must not leave scripted provider behaviour to the next one.
afterEach(() => {
  invalidResponses = 0;
  warningResponses = 0;
  invalidPatchResponses = 0;
  providerFaults = 0;
  chainedRoadmap = false;
  holdProvider = null;
  releaseProvider?.();
  releaseProvider = null;
});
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
  projectId = await projectWithPerformance(client, 'SQL');
  const start = await authenticatedFetch(`${baseUrl}/api/projects/${projectId}/commands/generate_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedPerformanceVersion: 1 }) });
  expect(start.status).toBe(202);
  const snapshot = await until(client, projectId, settledRoadmap);
  expect(snapshot).toMatchObject({ roadmap: { status: 'proposed', proposal: { concepts: [{ id: 'joins' }], targets: [{ id: 't1', requiredLevel: 2 }, { id: 't2', requiredLevel: 3 }, { id: 't3', requiredLevel: 3 }] } } });
  expect(providerInput).toContain('Scrivere query');
}, 180_000);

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
    // The approval is inside its transaction, waiting for the project row, when the client goes away.
    await expect.poll(() => projectLockAwaited(pool), { timeout: 30_000, interval: 50 }).toBe(true);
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
  const current = await until(client, projectId, settledPatch);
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
  const settled = await until(client, projectId, settledPatch);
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
}, 180_000);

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
    const latest = await until(client, projectId, settledPatch);
    expect(latest.roadmapPatch).toMatchObject({ version: 4, status: 'proposed', request: 'Proposta più recente' });
    releaseProvider?.();
    releaseProvider = null;
    // The older work has received its late result and ended.
    await waitForRoadmapWorkIdle(projectId);
    expect((await client.getProject(projectId)).roadmapPatch).toEqual(latest.roadmapPatch);
    expect((await client.getProject(projectId)).roadmap).toEqual(before.roadmap);
  } finally {
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
  }
}, 180_000);

it('shows deterministic blocking issues after finite corrections instead of declaring the patch valid', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  invalidPatchResponses = 8;
  const request = 'Cambia il percorso';
  const response = await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, expectedPatchVersion: before.roadmapPatch!.version, request });
  expect(response.status).toBe('accepted');
  const snapshot = await until(client, projectId, settledPatch);
  expect(snapshot.roadmapPatch).toMatchObject({ status: 'proposed', issues: expect.arrayContaining([expect.objectContaining({ severity: 'blocking' })]) });
  expect(snapshot.roadmap).toEqual(before.roadmap);
  expect(callsWith(request)).toBe(8);
}, 180_000);

it('recovers a received patch after worker interruption without invoking the provider again', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const before = await client.getProject(projectId);
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  const request = 'Rivedi la patch';
  await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, expectedPatchVersion: before.roadmapPatch!.version, request });
  await arrived.promise;
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
    await waitForBlockedCommit(pool, projectId);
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
  const snapshot = await until(client, projectId, settledPatch);
  expect(snapshot.roadmapPatch).toMatchObject({ status: 'proposed', request });
  expect(snapshot.roadmap).toEqual(before.roadmap);
  expect(callsWith(request)).toBe(1);
}, 180_000);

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
      const deadline = Date.now() + 60_000;
      let exercise = await client.getExercise(projectId, exerciseId);
      while (Date.now() < deadline && exercise.phase === 'evaluating') {
        await delay(100);
        exercise = await client.getExercise(projectId, exerciseId);
      }
      if (exercise.phase !== 'evaluated') throw new Error(`Evaluation did not complete: ${exercise.phase}`);
      return exercise.evidence.evidenceId;
    }
    const erasedEvidence = await answer(firstSessionId, 't1');
    const switched = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'joins', newChat: true });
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
}, 180_000);

it('requires a voluntary request for an unrecommended node and preserves its reason across a focus race', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const chainedProjectId = await projectWithPerformance(client, 'Percorso SQL');
  chainedRoadmap = true;
  try {
    await client.generateRoadmap(chainedProjectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const snapshot = await until(client, chainedProjectId, settledRoadmap);
    expect(snapshot.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(chainedProjectId, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
  } finally {
    chainedRoadmap = false;
  }
  const initial = await client.getProject(chainedProjectId);
  expect(initial.focus.availability).toContainEqual(expect.objectContaining({
    conceptId: 'advanced', availability: 'locked', isOpen: false,
    prerequisites: [expect.objectContaining({ conceptId: 'joins', targetCount: 3, attemptedTargetCount: 0, learnedTargetCount: 0, requiredLearnedTargetCount: 2 })],
  }));
  await expect(client.activateSession(chainedProjectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'recommendation', newChat: true })).rejects.toMatchObject({ status: 409, code: 'conflict' });
  const command = { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'advanced', access: 'learner_request' as const };
  const receipt = await client.activateSession(chainedProjectId, command);
  const opened = await client.getProject(chainedProjectId);
  expect(opened.focus.availability).toContainEqual(expect.objectContaining({ conceptId: 'advanced', availability: 'available_relaxed', isOpen: true }));
  expect(opened.focus.availability).toContainEqual(expect.objectContaining({ conceptId: 'expert', availability: 'locked', isOpen: false }));
  expect(opened.focus.access).toContainEqual(expect.objectContaining({
    conceptId: 'advanced', mode: 'relaxed', requestId: command.commandId,
    reasons: [expect.objectContaining({ prerequisiteId: 'joins', reason: 'learner_request', targetCount: 3, attemptedTargetCount: 0, learnedTargetCount: 0, requiredLearnedTargetCount: 2 })],
  }));
  const controller = new AbortController();
  // Bounds the stream read below: an activation that never shows up aborts the read instead of hanging the test.
  const streamDeadline = setTimeout(() => controller.abort(), 60_000);
  try {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${chainedProjectId}/events?after=${initial.asOfSeq}&protocol=1`, { signal: controller.signal });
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
    clearTimeout(streamDeadline);
    controller.abort();
  }
  const history = await client.getProjectEventHistory(chainedProjectId);
  expect(history.events).toContainEqual(expect.objectContaining({ type: 'session_switched', seq: receipt.seq, data: expect.objectContaining({ access: opened.focus.access }) }));
  const outcomes = await Promise.allSettled([
    client.activateSession(chainedProjectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'joins', newChat: true }),
    client.activateSession(chainedProjectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'expert', access: 'learner_request', newChat: true }),
  ]);
  expect(outcomes.filter((outcome) => outcome.status === 'fulfilled')).toHaveLength(1);
  expect(outcomes.filter((outcome) => outcome.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ status: 409, code: 'stale' }) })]);
  expect((await client.getProject(chainedProjectId)).focus.activationVersion).toBe(2);
}, 180_000);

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
  const after = await until(client, projectId, settledPatch);
  expect(after.roadmapPatch?.status).not.toBe('pending');
  expect(after.performances?.confirmed).toEqual(before.performances?.confirmed);
  expect(after.roadmap).toEqual(before.roadmap);
}, 180_000);

it('uses finite corrections and one new cycle, then refuses a blocking proposal', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL ripartenza');
  const sentinel = performanceId;
  invalidResponses = 4;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  let snapshot = await until(client, id, settledRoadmap);
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(callsWith(sentinel)).toBe(5);
  expect(providerInput).toContain('acyclicity');
  invalidResponses = 8;
  const earlier = callsWith(sentinel);
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1, expectedRoadmapVersion: snapshot.roadmap!.version, modification: 'Rivedi i prerequisiti' });
  snapshot = await until(client, id, (current) => current.roadmap?.status === 'failed' || (current.roadmap?.status === 'proposed' && current.roadmap.version !== snapshot.roadmap!.version));
  expect(snapshot.roadmap).toMatchObject({ status: 'failed', proposal: null });
  expect(callsWith(sentinel) - earlier).toBe(8);
  expect(providerInput).toContain('Rivedi i prerequisiti');
  expect(providerInput).toContain('previousProposal');
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/approve_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version }) });
  expect(response.status).toBe(409);
}, 240_000);

it('keeps a live provider invocation when another worker starts', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL worker concorrenti');
  const sentinel = performanceId;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  await environment.startWorker();
  // «Nothing happens» window: the new worker's recovery ran before it reported ready; this covers its first dispatch round.
  await delay(3_000);
  holdProvider = null;
  releaseProvider?.();
  releaseProvider = null;
  const snapshot = await until(client, id, (current) => current.roadmap?.status === 'proposed');
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(callsWith(sentinel)).toBe(1);
}, 180_000);

it('recovers a delivered roadmap job interrupted while waiting for a slot', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL slot interrotto');
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    for (let slot = 1; slot <= 4; slot++) await blocker.query('SELECT pg_advisory_lock($1, $2)', [1296389185, slot]);
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await pool.query(`SELECT 1 FROM worker_executions WHERE project_id = $1 AND work_type = 'generate_roadmap' AND started_at IS NULL AND completed_at IS NULL`, [id])).rowCount, { timeout: 60_000, interval: 100 }).toBe(1);
    await environment.killWorkers();
  } finally {
    await blocker.query('SELECT pg_advisory_unlock_all()');
    blocker.release();
    await pool.end();
  }
  await environment.startWorker();
  const snapshot = await until(client, id, (current) => current.roadmap?.status === 'proposed');
  expect(snapshot.roadmap?.status).toBe('proposed');
}, 180_000);

it('reuses an output stored before a worker crash without another provider call', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL ripresa');
  const sentinel = performanceId;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  const pool = createDatabase(environment.databaseUrl).pool;
  const blocker = await pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT id FROM projects WHERE id = $1 FOR UPDATE', [id]);
    holdProvider = null;
    releaseProvider?.();
    releaseProvider = null;
    await waitForBlockedCommit(pool, id);
    await environment.killWorkers();
    await blocker.query('ROLLBACK');
  } finally { blocker.release(); await pool.end(); }
  await environment.startWorker();
  const snapshot = await until(client, id, (current) => current.roadmap?.status === 'proposed');
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(callsWith(sentinel)).toBe(1);
}, 180_000);

it('does not allow a superseded generation or approval to replace the current proposal', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL concorrenza');
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  const releaseOld = releaseProvider;
  holdProvider = null;
  releaseProvider = null;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const snapshot = await until(client, id, (current) => current.roadmap?.status === 'proposed');
  expect(snapshot.roadmap).toMatchObject({ version: 2, status: 'proposed' });
  releaseOld?.();
  // The superseded work has received its late result and ended.
  await waitForRoadmapWorkIdle(id);
  expect((await client.getProject(id)).roadmap).toMatchObject({ version: 2, status: 'proposed' });
  const stale = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/approve_roadmap`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ commandId: newCommandId(), expectedVersion: 1 }) });
  expect(stale.status).toBe(409);
}, 180_000);

it('exposes remaining light warnings and explicitly accepts them on approval', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL avvisi');
  const sentinel = performanceId;
  warningResponses = 8;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const snapshot = await until(client, id, settledRoadmap);
  expect(callsWith(sentinel)).toBe(8);
  expect(snapshot.roadmap).toMatchObject({ status: 'proposed', issues: expect.arrayContaining([expect.objectContaining({ code: 'performance_without_required_concepts', severity: 'warning' })]) });
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: snapshot.roadmap!.version });
  expect((await client.getProject(id)).roadmap).toMatchObject({ status: 'approved', issues: expect.arrayContaining([expect.objectContaining({ code: 'performance_without_required_concepts' })]) });
}, 180_000);

it('counts an interrupted send after worker redelivery rather than resetting its cycle', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL interruzione');
  const sentinel = performanceId;
  const arrived = Promise.withResolvers<void>();
  holdProvider = arrived.resolve;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await arrived.promise;
  await environment.killWorkers();
  holdProvider = null;
  releaseProvider = null;
  invalidResponses = 3;
  await environment.startWorker();
  const snapshot = await until(client, id, settledRoadmap);
  expect(snapshot.roadmap?.status).toBe('proposed');
  expect(callsWith(sentinel)).toBe(5);
}, 180_000);

it('reports a provider failure without presenting a usable roadmap', async () => {
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  const id = await projectWithPerformance(client, 'SQL guasto');
  const sentinel = performanceId;
  providerFaults = 8;
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const snapshot = await until(client, id, settledRoadmap);
  expect(snapshot.roadmap).toMatchObject({ status: 'failed', proposal: null });
  expect(callsWith(sentinel)).toBe(8);
}, 180_000);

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

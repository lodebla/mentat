// An interactive exercise asked while the dispatcher is delivering the pool of an unlocked node must not wait behind the pool.
// The dispatcher lists the accepted works, then claims them one by one; a learner request can promote a pool preparation
// to interactive in between. Real Postgres, pg-boss and worker; the provider is a controlled local server.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { PgBoss } from 'pg-boss';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { administerExercise, createDatabase, exerciseBackgroundPreparationQueue, exercisePreparationQueue } from '@mentat/db';
import { MentatClient, newCommandId } from '../../../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../../../packages/testing/src/index';
import { dispatchPending } from './dispatch';
import { scheduleUnlockedExercisePools } from './exercise-preparation';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
/** The roadmap the double proposes for the next project. */
let roadmap = {
  concepts: [{ id: 'a', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] as string[] }],
  targets: [{ id: 'ta', conceptId: 'a', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
};

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const itemFor = (targetId: string, level: number, sequence: number) => level === 1
  ? { itemId: `d-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `d-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' };
let generated = 0;

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
      const name = input.tools[0]!.function.name;
      const content = input.messages.findLast((message) => message.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; draft?: object } : {};
      const output = name === 'propose_roadmap' ? { version: '1', ...roadmap, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: roadmap.concepts.map(({ id }) => id) }] }
        : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId!, preparation.level!, ++generated) }
        : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
        : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');

  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'dispatch@example.test', password: 'a-long-dispatch-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) {
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }
}, 180_000);

afterAll(async () => {
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

it('delivers a pool preparation promoted to interactive while the dispatcher is claiming the pool to the interactive queue', async () => {
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Dispatch', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const projectId = project.projectId;
  await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  // The test drives the dispatcher itself, so that no pool exists and nothing is delivered before the choreography below.
  await environment.stopWorkersGracefully();
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });

  const database = createDatabase(environment.databaseUrl);
  const boss = new PgBoss(environment.databaseUrl);
  const holder = await database.pool.connect();
  try {
    await boss.start();
    await boss.createQueue(exercisePreparationQueue);
    await boss.createQueue(exerciseBackgroundPreparationQueue);
    await scheduleUnlockedExercisePools(database, () => environment.clock.now());
    const pool = (await database.pool.query<{ id: string }>("SELECT id FROM work_items WHERE project_id = $1 AND work_type = 'prepare_exercise' ORDER BY accepted_seq", [projectId])).rows.map(({ id }) => id);
    expect(pool).toHaveLength(6);

    // The dispatcher lists the pool, then waits on its first claim.
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM work_items WHERE id = $1 FOR UPDATE', [pool[0]]);
    const dispatching = dispatchPending(database, boss, environment.clock);
    await eventually(
      async () => (await database.pool.query<{ waiting: number }>("SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE work_items SET queued_at%'")).rows[0]!.waiting,
      (waiting) => waiting === 1, 'The dispatcher did not reach its first claim.',
    );

    // The learner asks for that target now: the command promotes the latest pool preparation and commits before the dispatcher claims it.
    const owner = await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId]);
    // The test process has no coverage switch: the learner's «Lo so già» stands in for coverage (TAUGHT).
    const asked = await administerExercise(database.pool, { accountId: owner.rows[0]!.account_id, projectId, commandId: newCommandId(), targetId: 'ta', now: environment.clock.now(), alreadyKnown: true });
    if (asked.kind !== 'accepted') throw new Error(`The exercise was not requested: ${JSON.stringify(asked)}`);
    expect(pool.indexOf(asked.queueWorkId!)).toBeGreaterThan(0);
    await holder.query('ROLLBACK');
    await dispatching;

    // The background backlog yields to the interactive work, so that work must be deliverable while it waits.
    await environment.startWorker();
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercises?.some((exercise) => exercise.targetId === 'ta') ?? false, 'The requested exercise stayed behind the pool backlog.');
    expect(shown.exercises!.filter((exercise) => exercise.targetId === 'ta')).toHaveLength(1);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
    await boss.stop({ graceful: true, timeout: 5_000 });
    await database.pool.end();
  }
}, 180_000);

// L3POOL: the queued pool follows a change of the active node at the start of the next dispatcher tick, before the tick scans and
// delivers the accepted works, so a slow or blocked delivery never holds the old order.
it('re-ranks the queued pool for the new active node at the start of a dispatcher tick, before its deliveries', async () => {
  roadmap = {
    concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] }],
    targets: [
      { id: 'tj', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
      { id: 'ts', conceptId: 'subqueries', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
    ],
  };
  const project = await client.createProject({ commandId: newCommandId(), topic: 'Riordino', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  const projectId = project.projectId;
  await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  // The test drives the dispatcher itself: no worker takes a job while the queue is read.
  await environment.stopWorkersGracefully();
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });

  const database = createDatabase(environment.databaseUrl);
  const boss = new PgBoss(environment.databaseUrl);
  const holder = await database.pool.connect();
  const dispatches: Promise<void>[] = [];
  const claimsWaiting = async () => (await database.pool.query<{ waiting: number }>(
    "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE work_items SET queued_at%'")).rows[0]!.waiting;
  /** The pool of this project still waiting in the background queue, with its pg-boss priority. */
  const ranks = async () => (await database.pool.query<{ target_id: string; priority: number }>(
    `SELECT p.target_id, j.priority FROM pgboss.job j JOIN exercise_preparations p ON p.work_id::text = j.data->>'workId'
     WHERE j.name = $1 AND j.state = 'created' AND p.project_id = $2`, [exerciseBackgroundPreparationQueue, projectId])).rows;
  try {
    await boss.start();
    await boss.createQueue(exercisePreparationQueue);
    await boss.createQueue(exerciseBackgroundPreparationQueue);
    await scheduleUnlockedExercisePools(database, () => environment.clock.now());
    const pool = (await database.pool.query<{ id: string }>("SELECT id FROM work_items WHERE project_id = $1 AND work_type = 'prepare_exercise' ORDER BY accepted_seq", [projectId])).rows.map(({ id }) => id);
    expect(pool.length).toBeGreaterThan(2);

    // A tick delivers the pool with «Join» active, then waits on the claim of its last work.
    await holder.query('BEGIN');
    await holder.query('SELECT id FROM work_items WHERE id = $1 FOR UPDATE', [pool.at(-1)]);
    dispatches.push(dispatchPending(database, boss, environment.clock));
    await eventually(claimsWaiting, (waiting) => waiting === 1, 'The first tick did not reach its last claim.');
    const delivered = await ranks();
    expect(delivered).toHaveLength(pool.length - 1);
    expect(delivered.filter(({ target_id: target, priority }) => (target === 'tj') !== (priority > -4))).toEqual([]);

    // The learner moves to «Sottoquery»; the next tick re-ranks the queued pool before it reaches the same blocked claim.
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subqueries', newChat: true });
    dispatches.push(dispatchPending(database, boss, environment.clock));
    await eventually(claimsWaiting, (waiting) => waiting === 2, 'The second tick did not reach the blocked claim.');
    const reranked = await ranks();
    expect(reranked).toHaveLength(pool.length - 1);
    expect(reranked.filter(({ target_id: target, priority }) => (target === 'ts') !== (priority > -4))).toEqual([]);
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
    await Promise.all(dispatches);
    await boss.stop({ graceful: true, timeout: 5_000 });
    await database.pool.end();
    await environment.startWorker();
  }
}, 180_000);

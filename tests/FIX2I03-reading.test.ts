// FIX2I03 (second review of I03, `reviews/FIXI03-review.md`): the reading of a period comes from one snapshot, starts with the approval of
// the roadmap and keeps an answer whose outcome was contested as an attempt; a test-out and an ordinary exercise never join a preparation
// held for the other intent.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readProgressReading, type DatabaseConnection } from '../packages/db/src/index';
import type { ProgressReading } from '../packages/engine/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Pool = DatabaseConnection['pool'];

const DAY = 86_400_000;
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
let projectId = '';
let accountId = '';
let nextPatch: object = {};
// The services read a fixed clock: the project is created on 5 January and its roadmap is approved the day after.
let now = new Date('2026-01-05T09:00:00.000Z');
const createdAt = now;
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target and level it is asked for: L1 multiple choice, L2 completion.
let generated = 0;
const itemFor = (targetId: string, level: number) => {
  generated += 1;
  return level === 1
    ? { itemId: `fix2i03-${targetId}-l1-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `fix2i03-${targetId}-l2-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
}

async function reading(id: string, query = ''): Promise<ProgressReading> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/progress-reading${query}`);
  expect(response.status).toBe(200);
  return await response.json() as ProgressReading;
}

const measure = (value: ProgressReading, id: string) => value.measures.find((entry) => entry.id === id)!;

/** Answers the open exercise on the target, closes its perceived difficulty, waits for the evaluation and returns the exercise. */
async function answer(id: string, targetId: string, correct: boolean): Promise<string> {
  const snapshot = await eventually(() => client.getProject(id), (value) => (value.exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer'), `No open exercise on ${targetId}.`, 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', `The answer on ${targetId} was not accepted.`);
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', `The answer on ${targetId} was not evaluated.`);
  expect(evaluated).toMatchObject({ evidence: { outcome: correct ? 'pass' : 'fail' } });
  return exerciseId;
}

/** A new project of the account, with the roadmap of the controlled generator proposed and not yet approved. */
async function proposedProject(topic: string): Promise<{ id: string; roadmapVersion: number }> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  return { id, roadmapVersion: proposed.roadmap!.version };
}

/**
 * The pool a reading runs on: right after the first statement of the reading whose text matches `after`, `meanwhile` commits from other
 * connections, then the reading goes on. A reading from one snapshot does not see that commit; separate statements see it in part.
 */
function interleaved(pool: Pool, after: RegExp, meanwhile: () => Promise<void>): Pool {
  let done = false;
  const wrap = <T extends object>(target: T): T => new Proxy(target, {
    get(object, property) {
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== 'function') return value;
      const method = value as (...args: unknown[]) => unknown;
      if (property === 'connect') return async () => wrap(await (method.call(object) as Promise<object>));
      if (property !== 'query') return method.bind(object);
      return async (...args: unknown[]) => {
        const result = await method.apply(object, args);
        if (!done && typeof args[0] === 'string' && after.test(args[0])) {
          done = true;
          await meanwhile();
        }
        return result;
      };
    },
  });
  return wrap(pool);
}

describe('FIX2I03: the reading of a period is one snapshot, starts with the approval and counts a contested answer as an attempt', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (name === 'submit_exercise_draft') output = { item: { ...itemFor(preparation.targetId ?? 't1', preparation.level ?? 2), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fix2i03@example.test', password: 'a-long-fix2i03-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const proposed = await proposedProject('SQL');
    projectId = proposed.id;
    accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    await travel(1);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmapVersion });
    await eventually(() => client.getProject(projectId), (snapshot) => ['t1', 't2'].every((targetId) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted')), 'L2 items were not prepared.', 120_000);
    // t1 is learned; the only answer on t2 fails and its outcome is then contested.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 })).status).toBe('completed');
    await answer(projectId, 't1', true);
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 })).status).toBe('completed');
    const contested = await answer(projectId, 't2', false);
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: contested });
    await eventually(() => client.getExercise(projectId, contested), (view) => JSON.stringify(view).includes('Contestato'), 'The contest was not applied.');
  }, 400_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a period that ends before the approval of the roadmap has no population and no version in its context', async () => {
    const beforeApproval = await reading(projectId, `?to=${encodeURIComponent(new Date(createdAt.getTime() + 60 * 60 * 1000).toISOString())}`);
    for (const id of ['learned_targets', 'learned_concepts']) {
      expect(measure(beforeApproval, id)).toMatchObject({ value: 0, denominator: { value: 0 }, unmeasured: { count: 0 }, context: { roadmapVersions: [] } });
    }
    // Read through the approval, the same project counts the two targets of the version approved then.
    expect(measure(await reading(projectId), 'learned_targets').denominator.value).toBe(2);
  });

  it('a target whose only answer was contested was faced: it is not counted among the targets never faced', async () => {
    expect(measure(await reading(projectId), 'learned_targets')).toMatchObject({ value: 1, denominator: { value: 2 }, unmeasured: { count: 0 } });
  });

  it('a patch confirmed while the reading runs is in all of it or in none of it', async () => {
    await travel(1);
    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join esterna', requiredLevel: 2 } }] };
    const current = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: current.roadmap!.version, request: 'Precisa la join' });
    const patch = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'The patch was not proposed.');
    const input = { accountId, projectId, now };
    const before = await readProgressReading(database.pool, input);
    let confirmed = false;
    // The confirmation commits right after the reading read the approved roadmap.
    const during = await readProgressReading(interleaved(database.pool, /FROM project_roadmaps/, async () => {
      await client.confirmRoadmapPatch(projectId, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
      confirmed = true;
    }), input);
    const after = await readProgressReading(database.pool, input);
    expect(confirmed).toBe(true);
    // The learned target has a new revision to reconfirm: the readings before and after differ, the one made meanwhile is one of them.
    expect(after).not.toEqual(before);
    expect([before, after]).toContainEqual(during);
  }, 120_000);

  it('a test-out and an ordinary exercise never join a preparation held for the other: the second is refused and the first keeps its intent', async () => {
    const other = await proposedProject('SQL bis');
    // With no worker running, the preparations requested now stay pending and hold the continuation of the first request.
    await environment.stopWorkersGracefully();
    await client.approveRoadmap(other.id, { commandId: newCommandId(), expectedVersion: other.roadmapVersion });
    const refused = { status: 409, details: { conflictType: 'exercise_preparation_in_progress' } };
    expect((await client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't2', level: 2 })).status).toBe('accepted');
    await expect(client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't2', level: 2, testOut: true })).rejects.toMatchObject(refused);
    expect((await client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't1', level: 2, testOut: true })).status).toBe('accepted');
    await expect(client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't1', level: 2 })).rejects.toMatchObject(refused);

    await environment.startWorker();
    await answer(other.id, 't2', true);
    await answer(other.id, 't1', true);
    const value = await eventually(() => reading(other.id), (entry) => entry.history.targets.length === 2, 'The two targets were not learned.');
    expect(Object.fromEntries(value.history.targets.map(({ targetId, origin }) => [targetId, origin]))).toEqual({ t1: 'demonstrated', t2: 'path' });
  }, 300_000);
});

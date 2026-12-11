// I03: the personal reading (`GET /api/projects/:id/progress-reading`) keeps history, current mastery, memory and availability apart, with
// versioned measures; it belongs to its learner; a period is read from one snapshot, starts with the approval of the roadmap, keeps a contested
// answer as an attempt and names where the knowledge comes from; a test-out and an ordinary exercise never join a preparation held for the
// other intent, by a direct command or by a Tutor action.
// One environment with a fixed clock (`travel` restarts web and worker on a later day) and one controlled provider: each project names the
// roadmap it gets through its performance, and the Tutor actions scripted for it through its goal.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readProgressReading, type DatabaseConnection } from '../packages/db/src/index';
import type { ProgressReading } from '../packages/engine/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type Measure = { id: string; value: number; version: string | number; introducedAt: string; definition: string; denominator: unknown; sampleSize: number; unmeasured: unknown; period: unknown };
type Reading = { measures: Measure[]; observedRecall: unknown; fsrs: unknown };
type Pool = DatabaseConnection['pool'];
type TutorAction = { name: string; args: object };

const DAY = 86_400_000;
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
let nextPatch: object = {};
// The services read this clock; `travel` moves it.
let now = new Date('2026-01-05T09:00:00.000Z');

// The performance a project confirms chooses its roadmap: two independent nodes; one node with two targets; a node with a dependent one.
const performances = { independent: crypto.randomUUID(), oneNode: crypto.randomUUID(), dependent: crypto.randomUUID() };
const roadmapFor = (body: string) => body.includes(performances.dependent) ? {
  version: '1', concepts: [
    { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
    { id: 'sub', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  ],
  targets: [
    { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
    { id: 's1', conceptId: 'sub', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
  ],
  performances: [{ id: performances.dependent, description: 'Scrivere query', conceptIds: ['joins', 'sub'] }],
} : body.includes(performances.oneNode) ? {
  version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [
    { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
  ],
  performances: [{ id: performances.oneNode, description: 'Scrivere query', conceptIds: ['joins'] }],
} : {
  version: '1',
  concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
  targets: [
    { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
    { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
  ],
  performances: [{ id: performances.independent, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
};

/**
 * The Tutor actions scripted for a project, keyed by a sentinel in its goal: the Tutor's context carries the goal, so a turn of another project
 * (a late turn on the outcome of an evaluation) never takes them. `idle` answers once the steps are used; `inputs` records the project's requests.
 */
const tutorScripts = new Map<string, { steps: TutorAction[]; idle: TutorAction; inputs: string[] }>();
const explain: TutorAction = { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };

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
    ? { itemId: `i03-${targetId}-l1-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `i03-${targetId}-l2-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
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

/** A new project of the account, with the roadmap its performance names proposed and not yet approved; `goal` defaults to a plain one. */
async function proposedProject(topic: string, performanceId: string, expectedKnowledge = 'Join'): Promise<{ id: string; roadmapVersion: number }> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge, expectedCapabilities: 'Scrivere query' } })).projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  return { id, roadmapVersion: proposed.roadmap!.version };
}

// A project with two independent nodes, a settled pool, an active session on «joins» and one exercise the scripted Tutor administered.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const key = crypto.randomUUID();
  tutorScripts.set(key, { steps: [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } }], idle: explain, inputs: [] });
  const { id, roadmapVersion } = await proposedProject(topic, performances.independent, `Join e subquery ${key}`);
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: roadmapVersion });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

/** Every event of the public history: one page holds at most 100. */
async function allEvents(id: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

const readingUrl = (id: string, query = '') => `${environment.baseUrl}/api/projects/${id}/progress-reading${query}`;
async function reading(id: string, query = ''): Promise<ProgressReading> {
  const response = await authenticatedFetch(readingUrl(id, query));
  expect(response.status).toBe(200);
  return await response.json() as ProgressReading;
}
const measure = (value: ProgressReading, id: string) => value.measures.find((entry) => entry.id === id)!;

/** Answers the open exercise on the target (L1 multiple choice or L2 completion), closes its perceived difficulty, waits for the evaluation and returns the exercise. */
async function answer(id: string, targetId: string, correct: boolean): Promise<string> {
  const snapshot = await eventually(() => client.getProject(id), (value) => (value.exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer'), `No open exercise on ${targetId}.`, 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
  const response = (await client.getExercise(id, exerciseId)).item?.type === 'multiple_choice'
    ? { type: 'multiple_choice' as const, selectedOptionIds: [correct ? 'o1' : 'o2'] }
    : { type: 'completion' as const, answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] };
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', `The answer on ${targetId} was not accepted.`);
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', `The answer on ${targetId} was not evaluated.`);
  expect(evaluated).toMatchObject({ evidence: { outcome: correct ? 'pass' : 'fail' } });
  return exerciseId;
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

async function login(email: string, password: string): Promise<{ cookie: string }> {
  const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password }) });
  expect(response.status).toBe(200);
  return { cookie: response.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
}
const clientWith = (jar: { cookie: string }) => new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => {
  const headers = new Headers(init.headers);
  headers.set('cookie', jar.cookie);
  return fetch(input, { ...init, headers });
} });

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      const content = input.messages.findLast((message) => message.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
      let output: unknown;
      if (name === 'propose_roadmap') output = roadmapFor(body);
      else if (name === 'propose_roadmap_patch') output = nextPatch;
      else if (input.model === 'tutor') {
        const script = [...tutorScripts].find(([key]) => body.includes(key))?.[1];
        script?.inputs.push(JSON.stringify(input.messages));
        const next = script?.steps.shift() ?? script?.idle ?? explain;
        name = next.name;
        output = next.args;
      }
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i03@example.test', password: 'a-long-i03-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed; }
}, 60_000);

describe('I03 acceptance: the first personal reading keeps history, current mastery, memory and availability apart, with versioned measures', () => {
  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  async function readingOf(id: string): Promise<Reading> {
    const response = await authenticatedFetch(readingUrl(id));
    expect(response.status).toBe(200);
    return await response.json() as Reading;
  }

  it('declares every measure with definition, denominator, version and unmeasured cases, and keeps FSRS apart from observed recall', async () => {
    const { id } = await evaluatedPass('Prima lettura');
    const value = await readingOf(id);
    expect(value.measures.length).toBeGreaterThan(0);
    for (const entry of value.measures) {
      expect(entry).toMatchObject({ id: expect.any(String), definition: expect.any(String), introducedAt: expect.any(String), sampleSize: expect.any(Number) });
      expect(entry.version).toBeDefined();
      expect(entry.denominator).toBeDefined();
      expect(entry.unmeasured).toBeDefined();
      expect(entry.period).toBeDefined();
    }
    // An L1 pass with no delayed recall is not observed recall; the FSRS estimate is shown separately.
    expect(JSON.stringify(value.observedRecall)).not.toContain('t1');
    expect(value.fsrs).toBeDefined();
  }, 400_000);

  it('converges after a contest without duplicating on retry, and no other account reads it', async () => {
    const { id, exerciseId } = await evaluatedPass('Lettura e contestazione');
    const command = { commandId: newCommandId(), exerciseId };
    expect((await contest(id, command)).status).toBeLessThan(300);
    await eventually(() => client.getExercise(id, exerciseId), (view) => JSON.stringify(view).includes('Contestato'), 'Contest not applied.');
    const afterContest = await readingOf(id);
    expect((await contest(id, command)).status).toBeLessThan(300);
    // Whatever either command asked of the worker (the replacement of the contested item) is done before the reading is compared.
    await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercisePreparations ?? []).every((entry) => entry.status !== 'pending'), 'The work of the contest did not settle.');
    expect(await readingOf(id)).toEqual(afterContest);
    // The retried command is one fact in the history, not two.
    expect((await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_contested')).toHaveLength(1);

    // Another account, even one the administrator created, cannot read this learner's reading.
    const other = await client.createAccount({ email: 'i03-other@example.test', password: 'a-long-i03-other-password', birthYear: 1991 });
    const foreign = await login(other.email, 'a-long-i03-other-password');
    expect([403, 404]).toContain((await fetch(readingUrl(id), { headers: foreign })).status);
  }, 400_000);
});

describe('I03: the personal reading belongs to its learner', () => {
  it('an administrator cannot read another learner’s reading; a test account reads its own, out of the real sample', async () => {
    // The bootstrapped account of this file is the administrator.
    const readingWith = (projectId: string, jar: { cookie: string }) => fetch(readingUrl(projectId), { headers: { cookie: jar.cookie } });
    const adminJar = { cookie };
    await client.createAccount({ email: 'i03-learner@example.test', password: 'a-long-i03-learner-password', birthYear: 1991 });
    const learnerJar = await login('i03-learner@example.test', 'a-long-i03-learner-password');
    const { projectId } = await clientWith(learnerJar).createProject({ commandId: newCommandId(), topic: 'Statistica', goal: { expectedKnowledge: 'Media', expectedCapabilities: 'Calcolare' } });
    const own = await readingWith(projectId, learnerJar);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ realSample: true, measures: expect.any(Array) });
    expect([403, 404]).toContain((await readingWith(projectId, adminJar)).status);

    await client.createAccount({ email: 'i03-tester@example.test', password: 'a-long-i03-tester-password', birthYear: 1992, isTest: true });
    const testerJar = await login('i03-tester@example.test', 'a-long-i03-tester-password');
    const tester = await clientWith(testerJar).createProject({ commandId: newCommandId(), topic: 'Prove', goal: { expectedKnowledge: 'Prove', expectedCapabilities: 'Provare' } });
    const testerReading = await readingWith(tester.projectId, testerJar);
    expect(testerReading.status).toBe(200);
    expect(await testerReading.json()).toMatchObject({ realSample: false });
    expect([403, 404]).toContain((await readingWith(tester.projectId, learnerJar)).status);
  }, 300_000);
});

describe('FIX2I03: the reading of a period is one snapshot, starts with the approval and counts a contested answer as an attempt', () => {
  let projectId = '';
  let accountId = '';
  let createdAt = now;

  beforeAll(async () => {
    // The project is created on one day and its roadmap approved the day after.
    createdAt = now;
    const proposed = await proposedProject('SQL', performances.oneNode);
    projectId = proposed.id;
    accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    await travel(1);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmapVersion });
    await eventually(() => client.getProject(projectId), (snapshot) => ['t1', 't2'].every((targetId) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted')), 'L2 items were not prepared.', 120_000);
    // t1 is learned (a pass at level 1, then at its required level 2); the only answer on t2 fails and its outcome is then contested.
    for (let step = 0; step < 2; step += 1) {
      await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
      await answer(projectId, 't1', true);
    }
    await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't2' });
    const contested = await answer(projectId, 't2', false);
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: contested });
    await eventually(() => client.getExercise(projectId, contested), (view) => JSON.stringify(view).includes('Contestato'), 'The contest was not applied.');
  }, 400_000);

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
    const other = await proposedProject('SQL bis', performances.oneNode);
    // With no worker running, the preparations requested now stay pending and hold the continuation of the first request.
    await environment.stopWorkersGracefully();
    try {
      await client.approveRoadmap(other.id, { commandId: newCommandId(), expectedVersion: other.roadmapVersion });
      // Both targets have an L1 pass: the study exercise is at the required level, as a test-out is, so the two meet the same preparation.
      for (const targetId of ['t1', 't2']) await seedStudyPass(environment.databaseUrl, { projectId: other.id, targetId, at: now });
      const refused = { status: 409, details: { conflictType: 'exercise_preparation_in_progress' } };
      expect((await client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't2' })).status).toBe('accepted');
      await expect(client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't2', testOut: true })).rejects.toMatchObject(refused);
      expect((await client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't1', testOut: true })).status).toBe('accepted');
      await expect(client.administerExercise(other.id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refused);
    } finally {
      await environment.startWorker();
    }
    await answer(other.id, 't2', true);
    await answer(other.id, 't1', true);
    const value = await eventually(() => reading(other.id), (entry) => entry.history.targets.length === 2, 'The two targets were not learned.');
    expect(Object.fromEntries(value.history.targets.map(({ targetId, origin }) => [targetId, origin]))).toEqual({ t1: 'demonstrated', t2: 'path' });
  }, 300_000);
});

describe('FIX3I03: a Tutor exercise that meets a preparation held for another intent is refused with a reason the Tutor can act on', () => {
  it('answers a Tutor exercise with a quoted request, on a preparation held by a direct command, with a reason: the turn ends with the next action, not failed', async () => {
    const key = crypto.randomUUID();
    const script = { steps: [] as TutorAction[], idle: { name: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Cosa ricordi?' }, response: { kind: 'free_text' } } }, inputs: [] as string[] };
    tutorScripts.set(key, script);
    const { id, roadmapVersion } = await proposedProject('Conflitto di intento', performances.oneNode, `Join ${key}`);
    // With no worker running, the preparation the direct command asks for stays pending and holds its continuation.
    await environment.stopWorkersGracefully();
    try {
      await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: roadmapVersion });
      const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
      expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');

      const asked = { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' }, learnerRequest: { kind: 'less_load', quote: 'qualcosa di più leggero' } };
      script.steps.push({ name: 'exercise', args: asked });
      const focus = (await client.getProject(id)).focus;
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: focus.activationVersion, text: 'Vorrei qualcosa di più leggero, per favore.' });
      const turns = await eventually(async () => (await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE project_id=$1', [id])).rows, (rows) => rows.length > 0 && rows.every(({ status }) => status !== 'accepted' && status !== 'running'), 'The Tutor turn did not end.');

      // The Tutor was told why and chose again inside the same turn: nothing failed, nothing was administered, the held continuation is the direct one.
      expect(turns).toEqual([{ status: 'completed' }]);
      expect(script.inputs.length).toBeGreaterThanOrEqual(2);
      expect(script.inputs.at(-1)).toMatch(/in preparazione/i);
      const entries = await database.pool.query<{ action: string }>("SELECT action FROM tutor_entries WHERE project_id=$1 AND author='tutor' ORDER BY seq", [id]);
      expect(entries.rows.map(({ action }) => action)).toEqual(['ask']);
      const held = await database.pool.query<{ request: { learnerRequest?: unknown } }>("SELECT administration_request AS request FROM exercise_preparations WHERE project_id=$1 AND status='pending' AND level=1 AND administration_request IS NOT NULL", [id]);
      expect(held.rows).toHaveLength(1);
      expect(held.rows[0]!.request.learnerRequest).toBeUndefined();
      expect((await client.getProject(id)).exercises ?? []).toHaveLength(0);
    } finally {
      await environment.startWorker();
    }
  }, 300_000);
});

describe('FIXI03: the reading of a period names where the knowledge comes from and keeps its own roadmap', () => {
  let projectId = '';

  /** Answers the open exercise on the target correctly, closes its perceived difficulty and waits for the evaluation. */
  const pass = (targetId: string) => answer(projectId, targetId, true);

  beforeAll(async () => {
    const proposed = await proposedProject('SQL con sottoquery', performances.dependent);
    projectId = proposed.id;
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmapVersion });
    // The available node prepares its L2 items in background: the ordinary exercise on t2 finds one ready.
    await eventually(() => client.getProject(projectId), (snapshot) => ['t1', 't2'].every((targetId) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted')), 'L2 items were not prepared.', 120_000);

    // A direct test-out on the locked node: prepared on request, then administered by the worker's continuation.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 's1', testOut: true })).status).toBe('accepted');
    await pass('s1');
    // A direct test-out on the available node.
    await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1', testOut: true });
    await pass('t1');
    // Ordinary learning along the path: level 1, then the required level 2.
    for (let step = 0; step < 2; step += 1) {
      await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't2' });
      await pass('t2');
    }
    await eventually(() => reading(projectId), (value) => value.history.targets.length === 3, 'The three targets were not learned.');
  }, 400_000);

  it('a pass in a direct test-out is demonstrated knowledge, like a test-out run, and the breakdown says so', async () => {
    const value = await reading(projectId);
    expect(Object.fromEntries(value.history.targets.map(({ targetId, origin }) => [targetId, origin]))).toEqual({ s1: 'demonstrated', t1: 'demonstrated', t2: 'path' });
    expect(measure(value, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 }, breakdown: { path: 1, demonstrated: 2, total: 3 } });
  });

  it('a closed period keeps its denominators and context after a concept is removed; the current roadmap is read apart', async () => {
    // The learning happened in January; the patch comes in February.
    now = new Date('2026-02-05T09:00:00.000Z');
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    // The session of the bootstrap was issued on 5 January and lives 30 days (apps/web/src/lib/auth.ts): sign in again on the new date.
    cookie = (await login('i03@example.test', 'a-long-i03-password')).cookie;
    const january = `?to=${encodeURIComponent('2026-01-31T23:59:59.999Z')}`;
    const closed = await reading(projectId, january);
    expect(measure(closed, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 } });
    expect(measure(closed, 'learned_concepts')).toMatchObject({ value: 2, denominator: { value: 2 } });

    nextPatch = { operations: [{ type: 'remove_concept', conceptId: 'sub' }] };
    const before = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Togli le sottoquery' });
    const patch = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'The patch was not proposed.');
    await client.confirmRoadmapPatch(projectId, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
    expect((await client.getProject(projectId)).roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins']);

    // The same closed period reads the same: three of three, never «3 su 2», with the context of the version in force then.
    const reread = await reading(projectId, january);
    expect(reread.measures).toEqual(closed.measures);
    // Current mastery is the coverage of the current roadmap.
    expect(reread.currentMastery.map(({ targetId }) => targetId)).toEqual(['t1', 't2']);
    // A period across the patch counts every target in force during it and names both versions.
    const across = await reading(projectId);
    expect(measure(across, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 } });
    expect(measure(across, 'learned_targets').context.roadmapVersions).toHaveLength(2);
  }, 120_000);
});

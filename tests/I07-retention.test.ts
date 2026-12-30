// I07: retention read through the public API with the real worker and an injected clock. Recalls on the bounds of both windows, Good and
// Again as the worker persisted them, a delay outside both windows, an answer that measures no memory and a contested evidence give the same
// windows as the pure rules of the engine, with external telemetry off. The reading takes each evidence with the recall outcome and the FSRS
// rating persisted with it, from one snapshot: an evaluation committed while the reading runs is in all of it or in none of it.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readProgressReading, type DatabaseConnection } from '../packages/db/src/index';
import { calculateProgressReading, type ProgressReading, type ReadingObservation, type RoadmapStructure } from '../packages/engine/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
let now = new Date('2026-01-05T09:00:00.000Z');
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let database: DatabaseConnection;
let projectId = '';
let approvedAt = '';
const performanceId = crypto.randomUUID();
const roadmap: RoadmapStructure = {
  version: '1', concepts: [{ id: 'joins', prerequisiteIds: [] }],
  targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: '1', requiredLevel: 2 }],
};

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target and level it is asked for: L1 multiple choice (no memory measured), L2 recall.
let generated = 0;
const itemFor = (targetId: string, level: number) => {
  generated += 1;
  return level === 1
    ? { itemId: `i07-${targetId}-l1-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `i07-${targetId}-l2-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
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
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'i07-retention@example.test', password: 'a-long-i07-retention-password' });
}

type Answer = { exerciseId: string; answeredAt: string; level: 1 | 2; evidence: { evidenceId: string; outcome: string; recallOutcome?: 'success' | 'failure' | 'not_measured' | null; fsrsRating?: 1 | 3 | null; afterClarification?: boolean } };
const answers: Answer[] = [];

/** Opens the next exercise on t1, which the ladder serves at `level`, answers it now and waits for the worker's evaluation. */
async function answer(level: 1 | 2, correct: boolean): Promise<Answer> {
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
  const snapshot = await eventually(() => client.getProject(projectId), (value) => (value.exercises ?? []).some((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer'), 'No open exercise on t1.', 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer')!.exerciseId;
  expect((await client.getExercise(projectId, exerciseId)).item?.level).toBe(level);
  const response = level === 1
    ? { type: 'multiple_choice' as const, selectedOptionIds: [correct ? 'o1' : 'o2'] }
    : { type: 'completion' as const, answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] };
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'difficulty_pending', 'The answer was not accepted.');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The answer was not evaluated.');
  if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
  expect(evaluated.evidence.outcome).toBe(correct ? 'pass' : 'fail');
  const entry: Answer = { exerciseId, answeredAt: now.toISOString(), level, evidence: evaluated.evidence };
  answers.push(entry);
  return entry;
}

async function reading(): Promise<ProgressReading> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/progress-reading`);
  expect(response.status).toBe(200);
  return await response.json() as ProgressReading;
}

/** The pure rules on the same facts: each answer with the outcome and rating the worker persisted on its evidence. */
function pureReading(period: ProgressReading['period'], contested: ReadonlySet<string>): ProgressReading {
  const observations = answers.map(({ answeredAt, level, evidence }, index): ReadingObservation => ({
    id: evidence.evidenceId, targetId: 't1', targetRevision: '1', answeredAt, recordedAt: answeredAt, sequence: index + 1, answerSequence: index + 1,
    afterClarification: evidence.afterClarification ?? false, validity: contested.has(evidence.evidenceId) ? 'contested' : 'active',
    rating: evidence.fsrsRating ?? null, recallOutcome: evidence.recallOutcome ?? null, conceptId: 'joins', level, verdict: evidence.outcome,
    assessment: false, exerciseType: null, reviewerVersion: null, modelConfigId: null, policyVersion: 'pure', engineVersion: 'pure',
  }));
  return calculateProgressReading({ now, period, domain: 'SQL', roadmap, approvedAt, replacedRoadmaps: [], targetStarted: [], targetLearned: [], conceptLearned: [], currentTargets: [], observations, fsrs: [] });
}

/** What a retention window counts: every field but the shared declaration of definition, period and context. */
const counted = ({ retention }: ProgressReading) => ({
  windows: retention.windows.map(({ id, version, days, minDays, maxDays, status, successes, failures, rate, sampleSize, denominator, observedDelaysDays, observedTargets, notYetObservable, inWindow, pastWindow, excluded }) =>
    ({ id, version, days, minDays, maxDays, status, successes, failures, rate, sampleSize, denominator, observedDelaysDays, observedTargets, notYetObservable, inWindow, pastWindow, excluded })),
  withoutObservation: retention.withoutObservation,
  outsideWindows: retention.outsideWindows,
});
const windowOf = (value: ProgressReading, days: number) => value.retention.windows.find((entry) => entry.days === days)!;

type Pool = DatabaseConnection['pool'];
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

describe('I07: retention through the API with the real worker gives the windows of the pure rules', () => {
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
        if (name === 'propose_roadmap') output = { ...roadmap, concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: roadmap.targets.map((target) => ({ ...target, statement: `Spiegare ${target.id}` })), performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] };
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

    // No telemetry destination, and every level off: the personal reading needs none of it.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i07-retention@example.test', password: 'a-long-i07-retention-password', birthYear: 1990 });
    await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    projectId = (await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    approvedAt = (await client.getProject(projectId)).roadmap!.approvedAt!;
    await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === 't1' && entry.level === 2 && entry.status === 'admitted'), 'L2 items were not prepared.', 120_000);
  }, 400_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('recalls on the bounds of both windows count Good and Again as persisted, with their real delays; the rest is reported apart', async () => {
    // The first study exercise is at level 1: a pass that measures no memory, and no anchor for the recall that follows.
    const recognition = await answer(1, true);
    expect(recognition.evidence).toMatchObject({ recallOutcome: 'not_measured', fsrsRating: null });
    await travel(5);
    await answer(2, true); // the first valid observation: an anchor (5 days after the recognition, yet no recall)
    await travel(5);
    await answer(2, true); // 5 days: about 7, success
    await travel(9);
    await answer(2, false); // 9 days: about 7, failure
    await travel(25);
    await answer(2, true); // 25 days: about 30, success
    await travel(35);
    await answer(2, false); // 35 days: about 30, failure
    await travel(4);
    await answer(2, true); // 4 days: outside both windows
    await travel(5); // the last valid observation is 5 days old

    const value = await reading();
    expect(windowOf(value, 7)).toMatchObject({
      status: 'assessable', successes: 1, failures: 1, rate: 0.5, sampleSize: 2, denominator: { value: 2 }, observedDelaysDays: [5, 9],
      notYetObservable: 0, excluded: { differentRevision: 0, ineligible: 0, notActive: 0 },
    });
    expect(windowOf(value, 30)).toMatchObject({
      status: 'assessable', successes: 1, failures: 1, rate: 0.5, sampleSize: 2, denominator: { value: 2 }, observedDelaysDays: [25, 35],
      notYetObservable: 1, excluded: { differentRevision: 0, ineligible: 0, notActive: 0 },
    });
    expect(value.retention.outsideWindows.observedDelaysDays).toEqual([4]);
    expect(counted(value)).toEqual(counted(pureReading(value.period, new Set())));
  }, 600_000);

  it('a contested recall leaves the rate and stops being an anchor, as in the pure rules', async () => {
    const contested = answers[3]!; // the failure after 9 days
    await client.contestEvaluation(projectId, { commandId: newCommandId(), exerciseId: contested.exerciseId });
    await eventually(() => client.getExercise(projectId, contested.exerciseId), (view) => JSON.stringify(view).includes('Contestato'), 'Contest not applied.');
    const value = await reading();
    expect(windowOf(value, 7)).toMatchObject({ status: 'assessable', successes: 1, failures: 0, rate: 1, sampleSize: 1, observedDelaysDays: [5], excluded: { notActive: 1, ineligible: 0 } });
    // The next recall is measured from the last valid observation before the contested one.
    expect(windowOf(value, 30)).toMatchObject({ successes: 1, failures: 1, observedDelaysDays: [34, 35] });
    expect(counted(value)).toEqual(counted(pureReading(value.period, new Set([contested.evidence.evidenceId]))));
  }, 120_000);

  it('uses the 90-day gap even when the previous answer precedes the requested period', async () => {
    await travel(85); // Five days have already elapsed since the last answer.
    const open = await reading();
    expect(windowOf(open, 90)).toMatchObject({ inWindow: 1, pastWindow: 0, sampleSize: 0, rate: null });
    await answer(2, false);
    const recent = await client.getProgressReading(projectId, { from: open.period.to });
    expect(recent.retention.windows.find(({ days }) => days === 90)).toMatchObject({ observedTargets: 1, notYetObservable: 1,
      inWindow: 0, pastWindow: 0, successes: 0, failures: 1, rate: 0, observedDelaysDays: [90] });
  }, 120_000);

  describe('FIXI07: a recall evaluated while the reading runs is never read without its outcome', () => {
    let recallProjectId = '';
    let accountId = '';

    /** Opens the next exercise on t1 of the project and answers it correctly; the evaluation starts when the perceived difficulty is closed. */
    async function answerOpen(): Promise<string> {
      await client.administerExercise(recallProjectId, { commandId: newCommandId(), targetId: 't1' });
      const snapshot = await eventually(() => client.getProject(recallProjectId), (value) => (value.exercises ?? []).some((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer'), 'No open exercise on t1.', 120_000);
      const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer')!.exerciseId;
      const response = (await client.getExercise(recallProjectId, exerciseId)).item?.level === 1
        ? { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] }
        : { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] };
      await client.submitExerciseAnswer(recallProjectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
      await eventually(() => client.getExercise(recallProjectId, exerciseId), (view) => view.phase === 'difficulty_pending', 'The answer was not accepted.');
      return exerciseId;
    }
    async function evaluate(exerciseId: string): Promise<void> {
      await client.closeExerciseDifficulty(recallProjectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(recallProjectId, exerciseId), (view) => view.phase === 'evaluated', 'The answer was not evaluated.');
    }

    beforeAll(async () => {
      recallProjectId = (await client.createProject({ commandId: newCommandId(), topic: 'SQL in lettura', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
      await eventually(() => client.getProject(recallProjectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
      accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [recallProjectId])).rows[0]!.account_id;
      await client.confirmPerformances(recallProjectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
      await client.generateRoadmap(recallProjectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
      const proposed = await eventually(() => client.getProject(recallProjectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
      await client.approveRoadmap(recallProjectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
      await eventually(() => client.getProject(recallProjectId), (snapshot) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === 't1' && entry.level === 2 && entry.status === 'admitted'), 'L2 items were not prepared.', 120_000);
    }, 400_000);

    it('a recall evaluated between the reading of the administrations and of the evidence is in all of the reading or in none of it', async () => {
      // A level 1 pass first (it measures no memory), then the anchor: an L2 pass today; the recall a week later.
      await evaluate(await answerOpen());
      await evaluate(await answerOpen());
      await travel(7);
      const recall = await answerOpen();
      const input = { accountId, projectId: recallProjectId, now };
      const before = await readProgressReading(database.pool, input);
      let evaluated = false;
      // The worker commits the evaluation right after the reading read the administrations, before it reads the evidence.
      const during = await readProgressReading(interleaved(database.pool, /reviewer_model_config_id/, async () => {
        await evaluate(recall);
        evaluated = true;
      }), input);
      const after = await readProgressReading(database.pool, input);
      expect(evaluated).toBe(true);
      expect(windowOf(before!, 7)).toMatchObject({ sampleSize: 0, excluded: { ineligible: 0 } });
      expect(windowOf(after!, 7)).toMatchObject({ successes: 1, sampleSize: 1, observedDelaysDays: [7], excluded: { ineligible: 0 } });
      expect(windowOf(during!, 7).excluded.ineligible).toBe(0);
      expect([before, after]).toContainEqual(during);
    }, 400_000);
  });
});

// FIXI07 (review of I07, `reviews/I07-review.md`, finding 2): the reading takes each evidence with the recall outcome and the FSRS rating
// persisted with it, from one snapshot. An evaluation committed while the reading runs is in all of it or in none of it: a recall is never
// read without its outcome, so it never shows up as ineligible.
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
let now = new Date('2026-01-05T09:00:00.000Z');
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid L2 recall item for whatever target it is asked for.
let generated = 0;
const itemFor = (targetId: string) => {
  generated += 1;
  return { itemId: `fixi07-${targetId}-l2-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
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

/** Opens an L2 exercise on t1 and answers it correctly; the evaluation starts when the perceived difficulty is closed. */
async function answerOpen(): Promise<string> {
  await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
  const snapshot = await eventually(() => client.getProject(projectId), (value) => (value.exercises ?? []).some((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer'), 'No open exercise on t1.', 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === 't1' && entry.phase === 'awaiting_answer')!.exerciseId;
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'difficulty_pending', 'The answer was not accepted.');
  return exerciseId;
}

async function evaluate(exerciseId: string): Promise<void> {
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The answer was not evaluated.');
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

const windowOf = (value: ProgressReading, days: number) => value.retention.windows.find((entry) => entry.days === days)!;

describe('FIXI07: a recall evaluated while the reading runs is never read without its outcome', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'submit_exercise_draft') output = { item: { ...itemFor(preparation.targetId ?? 't1'), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixi07@example.test', password: 'a-long-fixi07-password', birthYear: 1990 });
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
    accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === 't1' && entry.level === 2 && entry.status === 'admitted'), 'L2 items were not prepared.', 120_000);
    // The anchor: a pass on the first day.
    await evaluate(await answerOpen());
  }, 400_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a recall evaluated between the reading of the administrations and of the evidence is in all of the reading or in none of it', async () => {
    await travel(7);
    const recall = await answerOpen();
    const input = { accountId, projectId, now };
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
  }, 120_000);
});

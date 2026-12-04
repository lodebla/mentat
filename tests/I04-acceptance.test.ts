// I04: the tester reads Elo per target (`GET /api/projects/:id/tester/elo`, refused while the tester view is off) and rebuilds each update
// from its administration: who may read it, how the rating and the item difficulty are declared, one consistent snapshot, and a cost that
// does not grow with the recalculations a scope has already superseded.
// One environment and one controlled provider; the Tutor actions scripted for a project are keyed by a sentinel in its goal.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readTesterElo, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type EloView = {
  targets: { targetId: string; level: number; rating: number; observations: number; status: string }[];
  administrations: { exerciseId: string; originalPrediction: number; predictionUsedForUpdate?: number | null; ratingBefore?: number; ratingAfter?: number; delta?: number; state: string; reason?: string; recalculationId?: string }[];
};
type TutorAction = { name: string; args: object };

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
const performanceId = crypto.randomUUID();
/** The Tutor actions scripted for a project, keyed by a sentinel in its goal: the Tutor's context carries the goal, so no turn of another project takes them. */
const tutorScripts = new Map<string, TutorAction[]>();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 'e15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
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

// A project with two independent nodes, a ready pool item on «joins», an active session on «joins» and one administered exercise.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const key = crypto.randomUUID();
  tutorScripts.set(key, [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Join e subquery ${key}`, expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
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

async function eloOf(id: string): Promise<EloView> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/tester/elo`);
  expect(response.status).toBe(200);
  return await response.json() as EloView;
}

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
      let output: unknown;
      if (name === 'propose_roadmap') output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: [
          { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
          { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
        ],
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
      };
      else if (input.model === 'tutor') {
        const next = [...tutorScripts].find(([key]) => body.includes(key))?.[1].shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
        name = next.name;
        output = next.args;
      }
      else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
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

  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i04@example.test', password: 'a-long-i04-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const self = (await client.listAccounts()).find((account) => account.email === 'i04@example.test')!;
  await client.updateAccount(self.accountId, { testerViewEnabled: true });
  await client.setTesterView({ active: true });
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

describe('I04 acceptance: the tester reads Elo per target and rebuilds each update from its administration', () => {
  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  it('shows priors without observations, keeps the prediction saved before the answer across toggling, and the signed update', async () => {
    const { id, exerciseId } = await administered('Elo spiegabile');
    const before = await eloOf(id);
    // No observation yet: prior 1000, zero observations, declared as an initial estimate.
    expect(before.targets.find((entry) => entry.targetId === 't2')).toMatchObject({ rating: 1000, observations: 0 });
    const saved = before.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    expect(typeof saved.originalPrediction).toBe('number');
    // Ordinary answers never carry Elo, before or after the answer.
    expect(JSON.stringify(await client.getExercise(id, exerciseId))).not.toMatch(/elo|rating|prediction/i);

    await client.setTesterView({ active: false });
    try {
      expect((await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/tester/elo`)).status).toBeGreaterThanOrEqual(400);
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
      expect(JSON.stringify(await client.getProject(id))).not.toMatch(/"(elo|rating|ratingBefore|originalPrediction)"/);
    } finally {
      await client.setTesterView({ active: true });
    }

    const after = await eloOf(id);
    const applied = after.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    // The prediction saved before the answer is unchanged; the update is rebuilt from this administration.
    expect(applied.originalPrediction).toBe(saved.originalPrediction);
    expect(applied.state).toBe('applied');
    expect(applied.delta).toBeGreaterThan(0);
    expect(applied.ratingAfter! - applied.ratingBefore!).toBeCloseTo(applied.delta!, 6);
    expect(after.targets.find((entry) => entry.targetId === 't1' && entry.level === 1)).toMatchObject({ observations: 1 });
  }, 400_000);

  it('a contest shows up as a recalculation with reason and id, never as a new administration', async () => {
    const { id, exerciseId } = await evaluatedPass('Ricalcolo Elo');
    const before = await eloOf(id);
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const after = await eventually(() => eloOf(id), (view) => view.administrations.some((entry) => entry.state === 'recalculated'), 'No recalculation shown.');
    const recalculated = after.administrations.filter((entry) => entry.state === 'recalculated');
    expect(recalculated).toHaveLength(1);
    expect(recalculated[0]).toMatchObject({ reason: expect.any(String), recalculationId: expect.any(String) });
    // The administrations are the same ones: a recalculation is not a new exercise.
    expect(new Set(after.administrations.map((entry) => entry.exerciseId))).toEqual(new Set(before.administrations.map((entry) => entry.exerciseId)));
    expect(after.administrations.find((entry) => entry.exerciseId === exerciseId)?.originalPrediction).toBe(before.administrations.find((entry) => entry.exerciseId === exerciseId)?.originalPrediction);
  }, 400_000);
});

describe('I04 tester Elo: access and the declared item difficulty, read on one evaluated pass', () => {
  // Both tests only read this project.
  let evaluated: { id: string; exerciseId: string };
  beforeAll(async () => {
    evaluated = await evaluatedPass('Elo riservato');
  }, 400_000);

  async function login(email: string, password: string): Promise<string> {
    const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password }) });
    expect(response.status).toBe(200);
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  }
  const read = (id: string, cookieHeader: string) => fetch(`${environment.baseUrl}/api/projects/${id}/tester/elo`, { headers: { cookie: cookieHeader } });

  it('is read only by the owner, with the view enabled and on, and never by someone else: not even an enabled account for another account\'s project', async () => {
    const { id } = evaluated;
    expect((await read(id, cookie)).status).toBe(200);
    expect((await fetch(`${environment.baseUrl}/api/projects/${id}/tester/elo`)).status).toBe(401);

    const other = await client.createAccount({ email: 'i04-other@example.test', password: 'a-long-i04-other-password', birthYear: 1993 });
    const otherCookie = await login(other.email, 'a-long-i04-other-password');
    // An account whose view was never enabled: refused. Enabled by the administrator but off: refused too (enabling is not consulting).
    expect((await read(id, otherCookie)).status).toBe(403);
    await client.updateAccount(other.accountId, { testerViewEnabled: true });
    expect((await read(id, otherCookie)).status).toBe(403);
    // On, it is still the other's own view: this project belongs to someone else.
    const otherClient = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', otherCookie); return fetch(input, { ...init, headers }); } });
    await otherClient.setTesterView({ active: true });
    const foreign = await read(id, otherCookie);
    expect(foreign.status).toBe(404);
    expect(await foreign.text()).not.toMatch(/rating|prediction|Elo/i);
  }, 120_000);

  it('declares the item difficulty an uncalibrated initial estimate and leaves it unchanged by the update', async () => {
    const { id, exerciseId } = evaluated;
    const view = await client.getTesterElo(id);
    expect(view).toMatchObject({ itemDifficultyCalibrated: false, parameters: { prior: 1000, itemK: 0 } });
    const row = view.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    expect(row).toMatchObject({ state: 'applied', grade: 'pass', eloScore: 1, itemDifficulty: { calibrated: false, itemAfter: null, itemDelta: null }, ratingBefore: 1000 });
    // The rating of the target and level is declared thinly observed, not mastery.
    expect(view.targets.find((entry) => entry.targetId === 't1' && entry.level === 1)).toMatchObject({ observations: 1, status: 'poorly_observed' });
    expect(view.targets.find((entry) => entry.targetId === 't2' && entry.level === 1)).toMatchObject({ rating: 1000, observations: 0, status: 'initial_estimate' });
  }, 120_000);
});

describe('FIXI04 tester Elo read: one consistent snapshot, one recalculation per scope', () => {
  /** The pool the read gets, with a hook after the query that lists the administrations (once) and a record of the rows each query returned. */
  function observed(afterAdministrations: () => Promise<void>): { pool: Pool; rows: { text: string; count: number }[] } {
    const rows: { text: string; count: number }[] = [];
    let fired = false;
    const wrap = (target: PoolClient): PoolClient => new Proxy(target, {
      get(poolClient, property) {
        if (property === 'query') {
          return async (...args: unknown[]) => {
            const result = await Reflect.apply(Reflect.get(poolClient, 'query'), poolClient, args);
            const text = typeof args[0] === 'string' ? args[0] : '';
            if (text) rows.push({ text, count: result.rows?.length ?? 0 });
            if (!fired && text.includes('LEFT JOIN exercise_evidences')) { fired = true; await afterAdministrations(); }
            return result;
          };
        }
        const value = Reflect.get(poolClient, property);
        return typeof value === 'function' ? value.bind(poolClient) : value;
      },
    });
    const pool = new Proxy(database.pool, {
      get(target, property) {
        if (property === 'connect') return async () => wrap(await target.connect());
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    return { pool, rows };
  }

  it('shows the rating and the administrations of one moment, even if an evaluation completes while the read is under way', async () => {
    const { id, exerciseId } = await administered('Lettura coerente');
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
    let completed = false;
    const spy = observed(async () => {
      // Between the read of the administrations and the later reads, the evaluation commits: the rating moves and the update appears.
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
      completed = true;
    });
    const outcome = await readTesterElo(spy.pool, accountId, id);
    expect(completed).toBe(true);
    if (outcome.kind !== 'ok') throw new Error('The read was refused.');
    const row = outcome.view.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    const target = outcome.view.targets.find((entry) => entry.targetId === 't1' && entry.level === 1)!;
    // Either the whole before (pending, nothing observed) or the whole after (applied, one observation): never the rating of one and the row of the other.
    expect([row.state, target.observations]).toSatisfy((pair: [string, number]) => (pair[0] === 'pending' && pair[1] === 0) || (pair[0] === 'applied' && pair[1] === 1));
    // The next read sees the evaluation.
    const later = await readTesterElo(database.pool, accountId, id);
    if (later.kind !== 'ok') throw new Error('The read was refused.');
    expect(later.view.administrations.find((entry) => entry.exerciseId === exerciseId)).toMatchObject({ state: 'applied' });
  }, 400_000);

  it('takes each administration from the latest of several consecutive recalculations of its scope, reading one recalculation per scope', async () => {
    const { id, exerciseId } = await evaluatedPass('Ricalcoli consecutivi');
    const facts = (await database.pool.query<{ account_id: string; evidence_id: string; elo_update: { state: object; learnerRatingAfter: number } }>(
      `SELECT p.account_id, e.id AS evidence_id, a.elo_update FROM exercise_administrations a JOIN projects p ON p.id = a.project_id JOIN exercise_evidences e ON e.exercise_id = a.id WHERE a.id = $1`, [exerciseId])).rows[0]!;
    const top = (await database.pool.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id = $1', [id])).rows[0]!.seq;
    // Five recalculations of the same scope, each rebuilding the rating a little differently and listing the same evidence; the last one is the one that counts.
    const ids: string[] = [];
    for (let index = 1; index <= 5; index += 1) {
      const recalculationId = crypto.randomUUID();
      ids.push(recalculationId);
      const after = 1000 + index;
      const update = { ...facts.elo_update, updateStatus: 'recalculated', reason: 'evidence_excluded', recalculationId, learnerRatingAfter: after, learnerDelta: after - 1000 };
      await database.pool.query(
        `INSERT INTO elo_recalculations (id, project_id, caused_by_evidence_id, event_id, seq, reason, target_id, target_revision, level, state, updates, recalculated_at)
         VALUES ($1, $2, $3, $4, $5, 'evidence_excluded', 't1', '1', 1, $6, $7, now())`,
        [recalculationId, id, facts.evidence_id, crypto.randomUUID(), top + index, JSON.stringify({ ...facts.elo_update.state, rating: after }), JSON.stringify([update])]);
    }
    const spy = observed(async () => undefined);
    const outcome = await readTesterElo(spy.pool, facts.account_id, id);
    if (outcome.kind !== 'ok') throw new Error('The read was refused.');
    const row = outcome.view.administrations.find((entry) => entry.exerciseId === exerciseId)!;
    expect(row).toMatchObject({ state: 'recalculated', recalculationId: ids[4], ratingAfter: 1005, delta: 5 });
    expect(outcome.view.targets.find((entry) => entry.targetId === 't1' && entry.level === 1)).toMatchObject({ rating: 1005 });
    // Structure of the read: it fetches the latest recalculation of each scope, not the whole history of recalculations to walk through.
    const fetched = spy.rows.find((entry) => entry.text.includes('FROM elo_recalculations') && entry.text.includes('updates'));
    expect(fetched?.count).toBe(1);
  }, 400_000);
});

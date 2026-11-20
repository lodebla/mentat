// E15: resumption, concurrency and stops without double effects, checked from the outside (POST, snapshot, history) with Postgres and
// real web and worker processes. A controlled provider holds the Reviewer on demand, so that a stop, a second worker or a revision
// change happens while an evaluation is really in flight; there is no seam in the worker.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];

interface Gate { entered: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> }
const newGate = (): Gate => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
/** One entry per Reviewer call, in order: the call waits until the gate is released (no entry: it answers at once). */
let verdictGates: Gate[] = [];
const verdictRequests: string[] = [];
/** Every call of the preparation roles (draft, solver, decision), and the decision calls held for one preparation. */
const generatorCalls: { name: string; text: string }[] = [];
let decisionHold: { gates: Gate[] } | null = null;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const closedItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: `Domanda ${itemId}: quale join conserva le righe senza corrispondenza a sinistra?`,
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
});
const openItem = (itemId: string) => ({
  itemId, knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: `Scenario ${itemId}: spiega perché un ordine ha un solo cliente.`, referenceAnswer: `Soluzione ${itemId}: la chiave del cliente.`,
  evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente' }, { id: 'c2', text: 'Dice che il cliente è uno solo' }] },
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
});

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

// A project with two independent nodes, a pool, an active session on «joins» and one administered exercise of the requested level.
async function administered(topic: string, level: 1 | 2): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

const openAnswer = { kind: 'answer', response: { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente.' } } as const;
const closedAnswer = { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } as const;

async function eventsOf(id: string, type: string, exerciseId: string) {
  const history = await client.getProjectEventHistory(id, undefined, 100);
  return history.events.filter((event) => event.type === type && JSON.stringify(event.refs).includes(exerciseId));
}

/** What an evaluation leaves behind: every count must be one after it, never more. */
async function effects(exerciseId: string) {
  const count = async (sql: string) => Number((await database.pool.query<{ n: string }>(sql, [exerciseId])).rows[0]!.n);
  return {
    evidences: await count('SELECT count(*) AS n FROM exercise_evidences WHERE exercise_id = $1'),
    snapshots: await count('SELECT count(*) AS n FROM memory_snapshots WHERE exercise_id = $1'),
    eloApplied: await count('SELECT count(*) AS n FROM exercise_administrations WHERE id = $1 AND elo_update IS NOT NULL'),
    completedWorks: await count(`SELECT count(*) AS n FROM work_items WHERE exercise_id = $1 AND status = 'completed'`),
  };
}

const answeredWithDifficulty = async (id: string, exerciseId: string, answer: typeof openAnswer | typeof closedAnswer) => {
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
};

const restarted = async () => {
  await environment.restart();
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
};

describe('E15: resumption, concurrency and stops without double effects', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { itemId?: string; level?: number; draft?: object } : {} as { itemId?: string; level?: number; draft?: object };
        if (name === 'submit_exercise_draft' || name === 'submit_solver_feedback' || name === 'submit_exercise_decision') generatorCalls.push({ name, text });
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
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: preparation.level === 2 ? openItem(preparation.itemId!) : closedItem(preparation.itemId!) };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') {
          verdictRequests.push(text);
          const gate = verdictGates.shift();
          if (gate) { gate.entered.resolve(); await gate.release.promise; }
          output = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        }
        else {
          const gate = decisionHold?.gates.shift();
          if (gate) { gate.entered.resolve(); await gate.release.promise; }
          output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        }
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e15-recovery@example.test', password: 'a-long-e15-recovery-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    for (const gate of verdictGates) gate.release.resolve();
    await database?.pool.end();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a stop while the difficulty is pending keeps the answer, starts no evaluation and offers the choices again; the evaluation then runs once', async () => {
    const { id, exerciseId } = await administered('Arresto in difficoltà', 1);
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: closedAnswer });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');

    await restarted();
    // The dispatcher runs every five seconds: one full tick passes before looking at the work.
    await delay(6_000);
    const back = await client.getExercise(id, exerciseId);
    expect(back).toMatchObject({ phase: 'difficulty_pending', answer: closedAnswer, difficulty: { status: 'pending' } });
    expect(await effects(exerciseId)).toEqual({ evidences: 0, snapshots: 0, eloApplied: 0, completedWorks: 0 });
    const work = await database.pool.query<{ status: string }>(`SELECT status FROM work_items WHERE exercise_id = $1`, [exerciseId]);
    expect(work.rows).toEqual([{ status: 'blocked' }]);

    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await eventsOf(id, 'exercise_evaluation_completed', exerciseId)).toHaveLength(1);
  }, 400_000);

  it('closing the app neither answers nor administers again; changing node with the answer missing asks for an answer or an explicit «Non lo so»', async () => {
    const { id, sessionId, exerciseId } = await administered('Chiusura e cambio nodo', 1);
    await restarted();
    await delay(6_000);
    const shown = await client.getProject(id);
    expect(shown.exercises).toHaveLength(1);
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(Number((await database.pool.query<{ n: string }>('SELECT count(*) AS n FROM exercise_administrations WHERE project_id = $1', [id])).rows[0]!.n)).toBe(1);
    expect(await effects(exerciseId)).toEqual({ evidences: 0, snapshots: 0, eloApplied: 0, completedWorks: 0 });

    // Leaving the node without an answer is refused, and nothing changes.
    await expect(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' })).rejects.toMatchObject({ status: 409 });
    expect((await client.getProject(id)).focus.activeSessionId).toBe(sessionId);
    // An explicit «Non lo so» is an answer: the node can change and the answer is evaluated once.
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'dont_know' } });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await eventsOf(id, 'exercise_answer_submitted', exerciseId)).toHaveLength(1);
  }, 400_000);

  it('an evaluation already started continues after a node change, leaves the suspended session suspended and is shown as arrived while away when the session is resumed', async () => {
    const { id, sessionId, exerciseId } = await administered('Valutazione in corso e cambio nodo', 2);
    const gate = newGate();
    verdictGates = [gate];
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;

    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ phase: 'evaluating' });
    gate.release.resolve();
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(evaluated).not.toHaveProperty('arrivedWhileAway');
    const after = await client.getProject(id);
    expect(after.focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');
    expect(after.focus.activeSessionId).not.toBe(sessionId);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });

    // Back on the node, the outcome is marked as arrived while the learner was elsewhere.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: after.focus.activationVersion, nodeId: 'joins', sessionId });
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ phase: 'evaluated', arrivedWhileAway: true });
  }, 400_000);

  it('a worker that stops before the commit leaves one evidence: the interrupted call is uncertain, one repetition is left, and the result is applied once', async () => {
    const { id, exerciseId } = await administered('Arresto prima del commit', 2);
    const first = newGate();
    verdictGates = [first];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await first.entered.promise;
    await environment.killWorkers();
    await environment.startWorker();
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    // The late answer of the call interrupted by the stop reaches nobody.
    first.release.resolve();
    await delay(1_000);
    expect(verdictRequests.length - calls).toBe(2);
    const attempts = await database.pool.query<{ status: string }>(
      `SELECT a.status FROM provider_attempts a JOIN exercise_evaluation_runs r ON r.id = a.evaluation_run_id WHERE r.exercise_id = $1 ORDER BY a.attempt_number`, [exerciseId]);
    expect(attempts.rows.map((row) => row.status)).toEqual(['uncertain', 'received']);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await eventsOf(id, 'exercise_evaluation_completed', exerciseId)).toHaveLength(1);
  }, 400_000);

  it('a received output stored before the commit is reused after a stop without a new call, and the result is applied once', async () => {
    const { id, exerciseId } = await administered('Output ricevuto', 2);
    const gate = newGate();
    verdictGates = [gate];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;
    // The commit is held at its first insert by a lock taken from the outside; the stored output is already there when the worker dies.
    const holder = await database.pool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE exercise_evidences IN SHARE ROW EXCLUSIVE MODE');
      gate.release.resolve();
      const stored = () => database.pool.query<{ status: string }>(
        `SELECT a.status FROM provider_attempts a JOIN exercise_evaluation_runs r ON r.id = a.evaluation_run_id WHERE r.exercise_id = $1`, [exerciseId]);
      await eventually(async () => (await stored()).rows.map((row) => row.status), (statuses) => statuses.join() === 'received', 'The output was not stored.');
      expect(await effects(exerciseId)).toEqual({ evidences: 0, snapshots: 0, eloApplied: 0, completedWorks: 0 });
      await environment.killWorkers();
    } finally {
      await holder.query('ROLLBACK');
      holder.release();
    }
    await environment.startWorker();
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(verdictRequests.length - calls).toBe(1);
    const attempts = await database.pool.query<{ status: string }>(
      `SELECT a.status FROM provider_attempts a JOIN exercise_evaluation_runs r ON r.id = a.evaluation_run_id WHERE r.exercise_id = $1 ORDER BY a.attempt_number`, [exerciseId]);
    expect(attempts.rows.map((row) => row.status)).toEqual(['received']);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await eventsOf(id, 'exercise_evaluation_completed', exerciseId)).toHaveLength(1);
  }, 400_000);

  it('two uncertain calls exhaust the budget: no third call, no grade, no evidence', async () => {
    const { id, exerciseId } = await administered('Due arresti', 2);
    const gates = [newGate(), newGate()];
    verdictGates = [...gates];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gates[0]!.entered.promise;
    await environment.killWorkers();
    await environment.startWorker();
    await gates[1]!.entered.promise;
    await environment.killWorkers();
    await environment.startWorker();
    const failed = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'error', 'The evaluation did not end in an error.');
    expect(failed).not.toHaveProperty('evidence');
    for (const gate of gates) gate.release.resolve();
    await delay(1_000);
    expect(verdictRequests.length - calls).toBe(2);
    expect(await effects(exerciseId)).toEqual({ evidences: 0, snapshots: 0, eloApplied: 0, completedWorks: 0 });
  }, 400_000);

  it('a second worker started while an evaluation is in flight does not take it over: one call, one evidence', async () => {
    const { id, exerciseId } = await administered('Due worker', 2);
    const gate = newGate();
    verdictGates = [gate];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;
    await environment.startWorker();
    await delay(6_000);
    expect(verdictRequests.length - calls).toBe(1);
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ phase: 'evaluating' });
    gate.release.resolve();
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(verdictRequests.length - calls).toBe(1);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await eventsOf(id, 'exercise_evaluation_completed', exerciseId)).toHaveLength(1);
  }, 400_000);

  it('a target revision that changes during the evaluation leaves its inputs as they were and does not certify the new revision', async () => {
    const { id, exerciseId } = await administered('Revisione cambiata', 2);
    const gate = newGate();
    verdictGates = [gate];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;
    const roadmap = await database.pool.query<{ proposal: { targets: { id: string; revision: string; statement: string }[] } }>('SELECT proposal FROM project_roadmaps WHERE project_id = $1', [id]);
    const proposal = roadmap.rows[0]!.proposal;
    proposal.targets = proposal.targets.map((target) => target.id === 't1' ? { ...target, revision: '2', statement: 'Spiegare una join con parole nuove' } : target);
    await database.pool.query('UPDATE project_roadmaps SET proposal = $2::jsonb WHERE project_id = $1', [id, JSON.stringify(proposal)]);
    gate.release.resolve();
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(evaluated).toMatchObject({ targetRevision: '1' });
    expect(verdictRequests.slice(calls).join('\n')).toContain('Spiegare una join');
    expect(verdictRequests.slice(calls).join('\n')).not.toContain('parole nuove');
    const evidence = await database.pool.query<{ target_revision: string }>('SELECT target_revision FROM exercise_evidences WHERE exercise_id = $1', [exerciseId]);
    expect(evidence.rows).toEqual([{ target_revision: '1' }]);
    const memory = await database.pool.query<{ target_revision: string }>('SELECT target_revision FROM target_memory_states WHERE project_id = $1 AND target_id = $2', [id, 't1']);
    expect(memory.rows.map((row) => row.target_revision)).toEqual(['1']);
    const snapshots = await database.pool.query<{ target_revision: string }>('SELECT target_revision FROM memory_snapshots WHERE exercise_id = $1', [exerciseId]);
    expect(snapshots.rows).toEqual([{ target_revision: '1' }]);
  }, 400_000);

  it('a worker that stops during the decision of a preparation reuses the stored draft and solver output; the interrupted decision is uncertain, consumes the budget and is not relaunched', async () => {
    const { id } = await administered('Preparazione interrotta', 1);
    // The next decision call is the one of this preparation (the pool has settled and nothing else is being prepared).
    const gate = newGate();
    const hold = { gates: [gate] };
    const before = generatorCalls.length;
    decisionHold = hold;
    const receipt = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const workId = receipt.workId;
    await gate.entered.promise;
    decisionHold = null;
    await environment.killWorkers();
    await environment.startWorker();
    const preparation = await eventually(async () => (await client.getProject(id)).exercisePreparations?.find((entry) => entry.workId === workId), (entry) => entry?.status !== 'pending', 'The preparation did not end.');
    expect(preparation).toMatchObject({ status: 'failed', failure: 'invocation_uncertain', itemId: null });
    gate.release.resolve();
    await delay(1_000);
    const calls = (name: string) => generatorCalls.slice(before).filter((call) => call.name === name).length;
    expect({ draft: calls('submit_exercise_draft'), solver: calls('submit_solver_feedback'), decision: calls('submit_exercise_decision') }).toEqual({ draft: 1, solver: 1, decision: 1 });
    const attempts = await database.pool.query<{ role: string; status: string }>('SELECT role, status FROM provider_attempts WHERE exercise_preparation_work_id = $1 ORDER BY attempt_number', [workId]);
    expect(attempts.rows.map((row) => `${row.role}:${row.status}`)).toEqual(['exercise_generator:received', 'solver:received', 'exercise_generator:uncertain']);
  }, 400_000);
});

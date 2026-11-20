// FIXE15: the recovery of an evaluation whose worker died, and a revision changed through the public patch commands while a `pass`
// is in flight. Real Postgres, web and workers; a controlled provider holds the Reviewer on demand; no seam in the worker.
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
/** When set, the Reviewer finds both criteria met, quoting the learner's open answer. */
let verdictPass = false;
let nextPatch: unknown = null;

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

describe('FIXE15: dead owners and revisions', () => {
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
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: preparation.level === 2 ? openItem(preparation.itemId!) : closedItem(preparation.itemId!) };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') {
          verdictRequests.push(text);
          const pass = verdictPass;
          const gate = verdictGates.shift();
          if (gate) { gate.entered.resolve(); await gate.release.promise; }
          output = pass
            ? { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] }
            : { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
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

  const workStatus = async (exerciseId: string) => (await database.pool.query<{ status: string }>(`SELECT status FROM work_items WHERE exercise_id = $1`, [exerciseId])).rows.map((row) => row.status).join();
  const attemptStatuses = async (exerciseId: string) => (await database.pool.query<{ status: string }>(
    `SELECT a.status FROM provider_attempts a JOIN exercise_evaluation_runs r ON r.id = a.evaluation_run_id WHERE r.exercise_id = $1 ORDER BY a.attempt_number`, [exerciseId])).rows.map((row) => row.status);

  it('a worker that dies after another worker passed its recovery of dead owners leaves its evaluation to be recovered, not stuck', async () => {
    const { id, exerciseId } = await administered('Proprietario morto durante l’avvio', 2);
    const gate = newGate();
    verdictGates = [gate];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;
    // The second worker starts while the first is alive and is held at the credential vault, which it reaches after the recovery of dead
    // owners: the first worker then dies, after that recovery and before the second one recovers evaluations.
    const holder = await database.pool.connect();
    let starting: Promise<void> | undefined;
    try {
      await holder.query('SELECT pg_advisory_lock($1)', [475839104]);
      starting = environment.startWorker();
      await eventually(async () => Number((await database.pool.query<{ n: string }>(
        `SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND objid = $1 AND classid = 0 AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`, [475839104])).rows[0]!.n),
      (waiting) => waiting === 1, 'The second worker did not reach the vault.');
      await environment.killOldestWorker();
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [475839104]);
      holder.release();
    }
    await starting;
    gate.release.resolve();
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'The evaluation of the dead worker was not recovered.');
    expect(verdictRequests.length - calls).toBe(2);
    expect(await attemptStatuses(exerciseId)).toEqual(['uncertain', 'received']);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
    expect(await workStatus(exerciseId)).toBe('completed');
  }, 400_000);

  it('a worker that dies later, while another worker is running, has its evaluation recovered by the periodic reconciliation', async () => {
    const { id, exerciseId } = await administered('Proprietario morto più tardi', 2);
    const gate = newGate();
    verdictGates = [gate];
    const calls = verdictRequests.length;
    await answeredWithDifficulty(id, exerciseId, openAnswer);
    await gate.entered.promise;
    await environment.startWorker();
    await delay(1_000);
    expect(await workStatus(exerciseId)).toBe('running');
    expect(verdictRequests.length - calls).toBe(1);
    await environment.killOldestWorker();
    gate.release.resolve();
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'The evaluation of the dead worker was not recovered.');
    expect(verdictRequests.length - calls).toBe(2);
    expect(await attemptStatuses(exerciseId)).toEqual(['uncertain', 'received']);
    expect(await effects(exerciseId)).toEqual({ evidences: 1, snapshots: 1, eloApplied: 1, completedWorks: 1 });
  }, 400_000);

  it('a pass in flight when a target changes revision through the public patch commands stays on its revision and certifies nothing on the new one', async () => {
    const { id, exerciseId } = await administered('Pass e revisione cambiata', 2);
    const gate = newGate();
    verdictGates = [gate];
    verdictPass = true;
    try {
      await answeredWithDifficulty(id, exerciseId, openAnswer);
      await gate.entered.promise;
      nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una join con parole nuove', requiredLevel: 2 } }] };
      const before = await client.getProject(id);
      await client.requestRoadmapPatch(id, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Riformula il primo obiettivo' });
      const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'The patch was not proposed.');
      await client.confirmRoadmapPatch(id, { commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version });
      const changed = await client.getProject(id);
      expect(changed.roadmap?.proposal?.targets.find((target) => target.id === 't1')).toMatchObject({ revision: '2' });
      gate.release.resolve();
    } finally {
      verdictPass = false;
    }
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(evaluated).toMatchObject({ targetRevision: '1', evidence: { outcome: 'pass' } });

    const final = await client.getProject(id);
    const learning = final.learning as unknown as { concessions: { targetLearned: { targetId: string; targetRevision: string }[] }; projections: { targets: { targetId: string; progress: string; needsVerification: boolean; scope: { targetRevision: string } }[] } };
    // The pass belongs to revision 1: nothing says t1 is learned on revision 2, and revision 2 asks for a new verification.
    expect(learning.concessions.targetLearned.filter((fact) => fact.targetId === 't1' && fact.targetRevision !== '1')).toEqual([]);
    const projection = learning.projections.targets.find((target) => target.targetId === 't1');
    expect(projection).toMatchObject({ scope: { targetRevision: '2' }, needsVerification: true });
    expect(projection?.progress).not.toBe('learned');
    const memory = await database.pool.query<{ target_revision: string }>('SELECT target_revision FROM target_memory_states WHERE project_id = $1 AND target_id = $2', [id, 't1']);
    expect(memory.rows.map((row) => row.target_revision)).not.toContain('2');
    const evidence = await database.pool.query<{ target_revision: string }>('SELECT target_revision FROM exercise_evidences WHERE exercise_id = $1', [exerciseId]);
    expect(evidence.rows.map((row) => String(row.target_revision))).toEqual(['1']);
  }, 400_000);
});

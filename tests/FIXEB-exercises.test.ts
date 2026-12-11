// Regressions for the confirmed findings of the Esercizi B review (E05, E06): targeted session erasure,
// Elo state composition across late retries, and the worker's deferred administration against a running Tutor turn.
// Public API, CLI and a controlled HTTP provider; the database is read only to assert what survives erasure or is stored.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const secret = 'RISERVATO-FIXEB-rimane-nella-replica';
const answerText = `${secret}: si legge il dato vecchio dalla replica in ritardo.`;
/** Each answer names its exercise, so that the Reviewer can fail the evaluation of one exercise and no other. */
const openAnswer = (exerciseId: string) => ({ kind: 'answer', response: { type: 'open_short', text: `${answerText} (${exerciseId})` } }) as const;

let generated = 0;
const itemFor = (targetId: string, level: number, band: string | undefined) => level === 1
  ? { itemId: `fixeb-${++generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: band ?? 'intermediate', level,
      type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `fixeb-${++generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: level === 2 ? 'recall' : 'none', difficultyBand: band ?? 'intermediate', level,
      type: 'open_short', prompt: `Perché una lettura subito dopo una scrittura può restituire il dato vecchio? (${generated})`,
      referenceAnswer: 'La replica letta non ha ancora ricevuto la modifica dal primary.',
      evaluation: { criteria: [{ id: 'c1', text: 'Nomina il dato vecchio', ...(level === 2 ? { measurement: 'recall' } : {}) }, { id: 'c2', text: 'Nomina il ritardo della replica', ...(level === 2 ? { measurement: 'recall' } : {}) }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' };

/** The exercises whose evaluation the Reviewer fails, selected by the answer in the request; any other gets a valid verdict. */
const faulting = new Set<string>();
let holdDrafts = false;
const heldDrafts: { reply: () => void }[] = [];
let holdTutor = false;
const heldTutor: { reply: () => void }[] = [];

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

async function readyProject(topic: string): Promise<string> {
  const created = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Repliche', expectedCapabilities: 'Spiegare il ritardo' } });
  const id = created.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Spiegare il ritardo' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Initial pool did not settle.');
  return id;
}

async function answerAndClose(projectId: string, exerciseId: string, beforeClose?: () => Promise<void>): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: openAnswer(exerciseId) });
  await beforeClose?.();
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
}

/** The injected clock is fixed, so order-by-time tie-breaks are made explicit at the database boundary. */
async function setTimes(exerciseId: string, field: 'shown_at' | 'answered_at', at: Date): Promise<void> {
  const connection = await database.pool.connect();
  try {
    await connection.query('BEGIN');
    await connection.query('SET LOCAL session_replication_role = replica');
    await connection.query(`UPDATE exercise_administrations SET ${field} = $2 WHERE id = $1`, [exerciseId, at]);
    await connection.query('COMMIT');
  } finally {
    connection.release();
  }
}

describe('FIXEB: Esercizi B review findings', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.model === 'tutor' ? 'explain' : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        if (name === 'submit_verdict' && [...faulting].some((exerciseId) => text.includes(exerciseId))) {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'provider failed' } }));
          return;
        }
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare il ritardo di replica', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Spiegare il ritardo', conceptIds: ['joins'] }],
        };
        else if (name === 'submit_exercise_draft') output = { item: itemFor(preparation.targetId ?? 't1', preparation.level ?? 2, preparation.difficultyBand) };
        else if (name === 'submit_solver_feedback') output = { answer: 'La replica è in ritardo.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'submit_verdict') output = { criteria: [{ id: 'c1', met: true, quote: 'dato vecchio' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        else if (name === 'explain') output = { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Ecco la spiegazione del Tutor sulle join.' } };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        const reply = () => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'fixeb', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"fixeb","object":"chat.completion.chunk","created":1,"model":"fixeb","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        };
        if (holdDrafts && name === 'submit_exercise_draft') heldDrafts.push({ reply });
        else if (holdTutor && name === 'explain') heldTutor.push({ reply });
        else reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixeb@example.test', password: 'a-long-fixeb-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    holdDrafts = false;
    holdTutor = false;
    for (const pending of [...heldDrafts.splice(0), ...heldTutor.splice(0)]) pending.reply();
    await database?.pool.end();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('erases exercise and answer copies of a session even when its evaluation failed and left no evidence', async () => {
    const projectId = await readyProject('Erasure without evidence');
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = (await client.getProject(projectId)).focus.activeSessionId!;
    // A valid level 1 pass: the study exercise is an open question of level 2, graded by the Reviewer.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    faulting.add(exerciseId);
    await answerAndClose(projectId, exerciseId);
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'The evaluation did not fail.');
    faulting.delete(exerciseId);
    // An independent preparation saves a project snapshot that copies the exercise and the original answer.
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'Independent preparation did not settle.');
    const stored = async () => (await database.pool.query<{ text: string }>('SELECT data::text AS text FROM project_events WHERE project_id = $1', [projectId])).rows.map((row) => row.text).join('\n');
    expect(await stored()).toContain(secret);

    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');

    const history = await stored();
    expect(history).not.toContain(secret);
    expect(history).not.toContain(exerciseId);
    expect(JSON.stringify(await client.getProject(projectId))).not.toContain(secret);
    expect((await database.pool.query('SELECT 1 FROM exercise_administrations WHERE id = $1', [exerciseId])).rowCount).toBe(0);
  }, 180_000);

  it('composes Elo updates in application order when a failed answer is retried after later evaluations', async () => {
    const projectId = await readyProject('Elo order');
    // A valid level 1 pass: the study exercises are open questions of level 2, graded by the Reviewer.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1' });
    const base = new Date('2026-03-01T10:00:00.000Z').getTime();
    const administer = async (minute: number) => {
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
      await setTimes(exerciseId, 'shown_at', new Date(base + minute * 60_000));
      return exerciseId;
    };
    const finish = async (exerciseId: string, minute: number) => {
      await answerAndClose(projectId, exerciseId, () => setTimes(exerciseId, 'answered_at', new Date(base + minute * 60_000 + 30_000)));
    };
    const elo = async (exerciseId: string) => (await database.pool.query<{ prediction: { observationsAtPrediction: number }; update: { state: { observations: number } | null } | null }>(
      'SELECT elo_prediction AS prediction, elo_update AS update FROM exercise_administrations WHERE id = $1', [exerciseId])).rows[0]!;

    // A is answered first but its evaluation fails; B is then evaluated validly.
    const a = await administer(0);
    faulting.add(a);
    await finish(a, 0);
    await eventually(() => client.getExercise(projectId, a), (view) => view.phase === 'error', 'A did not fail.');
    faulting.delete(a);
    const b = await administer(1);
    await finish(b, 1);
    await eventually(() => client.getExercise(projectId, b), (view) => view.phase === 'evaluated', 'B was not evaluated.');
    // The explicit retry of A succeeds after B, then C is administered and evaluated.
    await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId: a });
    await eventually(() => client.getExercise(projectId, a), (view) => view.phase === 'evaluated', 'The retry of A was not evaluated.');
    const afterB = await elo(b);
    const afterA = await elo(a);
    const c = await administer(2);
    expect((await elo(c)).prediction.observationsAtPrediction).toBe(2);
    await finish(c, 2);
    await eventually(() => client.getExercise(projectId, c), (view) => view.phase === 'evaluated', 'C was not evaluated.');

    expect((await elo(c)).update?.state?.observations).toBe(3);
    // Earlier predictions and updates are immutable facts.
    expect(await elo(b)).toEqual(afterB);
    expect(await elo(a)).toEqual(afterA);
    expect(afterB.update?.state?.observations).toBe(1);
    expect(afterA.update?.state?.observations).toBe(2);
  }, 240_000);

  it('does not publish a Tutor explanation while a deferred administration has opened the exercise', async () => {
    const projectId = await readyProject('Deferred administration');
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(projectId)).focus;
    // The level 1 items of the pool are retired: the explicit request finds no item of its level, is accepted and continues in the worker.
    await database.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
       WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=1 AND item_id IS NOT NULL`, [projectId]);
    holdDrafts = true;
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' });
    expect(receipt.status).toBe('accepted');
    await eventually(async () => heldDrafts.length, (count) => count === 1, 'The preparation did not start.');
    // The learner keeps chatting during the preparation; the Tutor's reply is held.
    holdTutor = true;
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Intanto continuiamo.' });
    await eventually(async () => heldTutor.length, (count) => count === 1, 'The Tutor turn did not start.');
    // The preparation finishes first and the exercise is shown.
    holdDrafts = false;
    for (const pending of heldDrafts.splice(0)) pending.reply();
    await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.phase === 'awaiting_answer'), 'The prepared exercise was not administered.');
    // Only now the Tutor concludes with an explanation of the same target.
    holdTutor = false;
    for (const pending of heldTutor.splice(0)) pending.reply();
    await eventually(async () => (await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE project_id = $1', [projectId])).rows,
      (turns) => turns.every(({ status }) => status !== 'accepted' && status !== 'running'), 'The Tutor turn did not end.');

    const snapshot = await client.getProject(projectId);
    expect(snapshot.exercises?.some((entry) => entry.phase === 'awaiting_answer')).toBe(true);
    expect(snapshot.conversation?.entries.some((entry) => entry.author === 'tutor')).toBe(false);
  }, 180_000);
});

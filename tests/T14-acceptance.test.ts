// T14 and T16 on one environment: changing node suspends the session with its pending facts, the continuity summary is a durable
// request the resumed Tutor settles, a resumed node brings back what was left half done, and a stale tab cannot write on the
// suspended node. «Rispondo “Non lo so” e cambio nodo» is `dontKnowExerciseId` on `activate_session`; the continuity summary is
// written by the `continuity_summary` role (model `summary`).
// Every test studies its own project. Provider calls are attributed to a project through the database (continuity attempts) or
// through text that only that test writes; `studying()` waits for the Tutor turns of earlier tests before handing out a project.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { activateLearningSession, createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
const performanceId = crypto.randomUUID();
const CONTINUITY_MARKER = 'CONTINUITA-T14';
const OPEN_QUESTION = 'Quale tabella sta a sinistra nella tua query?';
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
// Continuity summaries whose input contains `marker` fail `remaining` more times; summaries of other projects are untouched.
let summaryFault: { marker: string; remaining: number } | null = null;
let tutorGate: PromiseWithResolvers<void> | null = null;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 't14-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 120_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

// A project with two independent nodes, a ready pool item on «joins», and an active session on «joins». It is handed out only
// once no Tutor turn of an earlier test is running or about to run in an active session, so no late turn consumes this test's script.
async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  await expect.poll(async () => (await database.pool.query(
    "SELECT 1 FROM tutor_turns t JOIN learning_sessions s ON s.id = t.session_id WHERE t.status = 'running' OR (t.status = 'accepted' AND s.status = 'active')",
  )).rowCount, { timeout: 120_000 }).toBe(0);
  tutorScript.length = 0;
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
  return { id, sessionId: activation.refs.sessionId! };
}

const active = (snapshot: ProjectSnapshot) => snapshot.focus.sessions.filter((session) => session.status === 'active');
// Provider calls for the continuity summaries of one project (an attempt is recorded for every call, failed ones included).
const continuityCalls = async (projectId: string) => (await database.pool.query("SELECT 1 FROM context_summary_attempts WHERE project_id=$1 AND kind='continuity' AND model_config_id IS NOT NULL", [projectId])).rowCount;

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
      let name = input.tools[0]!.function.name;
      const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
        ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
      if (input.model === 'summary' && summaryFault && summaryFault.remaining > 0 && body.includes(summaryFault.marker)) {
        summaryFault.remaining -= 1;
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'summary down' } }));
        return;
      }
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
      else if (input.model === 'summary') output = { summary: `${CONTINUITY_MARKER}: stavamo confrontando LEFT e INNER JOIN.` };
      else if (input.model === 'tutor') {
        tutorRequests.push(body);
        const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
        name = (next as { name: string }).name;
        output = (next as { args: object }).args;
      }
      else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
      if (input.model === 'tutor' && tutorGate) await tutorGate.promise;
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
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 't14@example.test', password: 'a-long-t14-password', birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}, 180_000);

afterAll(async () => {
  tutorGate?.resolve();
  await database?.pool.end();
  await environment?.close();
  if (server) { const closed = once(server, 'close'); server.close(); await closed; }
}, 60_000);

describe('T14 acceptance: changing node suspends the session with its pending facts and resumes it with a continuity summary', () => {
  it('suspends immediately keeping the open question and resumes with a continuity summary', async () => {
    const { id, sessionId } = await studying('Continuità');
    tutorScript.push({ name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: OPEN_QUESTION }, response: { kind: 'free_text' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 120_000 }).toContain(OPEN_QUESTION);
    const progressBefore = JSON.stringify((await client.getProject(id)).learning ?? null);

    // No unanswered exercise: the change is immediate.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true });
    const afterChange = await client.getProject(id);
    expect(active(afterChange).map((session) => session.nodeId)).toEqual(['subquery']);
    expect(afterChange.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'suspended', nodeId: 'joins' });
    // The unanswered ask stays with the suspended session; progress and availability are not touched by the change.
    expect(JSON.stringify(afterChange.learning ?? null)).toBe(progressBefore);
    await expect.poll(() => continuityCalls(id), { timeout: 120_000 }).toBeGreaterThan(0);

    // Resuming «joins»: the open question is still there and the Tutor gets the continuity summary.
    const tutorBefore = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const resumed = await client.getProject(id);
    expect(resumed.focus.activeSessionId).toBe(sessionId);
    expect(JSON.stringify(resumed.conversation)).toContain(OPEN_QUESTION);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'La tabella degli ordini' });
    await expect.poll(() => tutorRequests.slice(tutorBefore).some((body) => body.includes('La tabella degli ordini')), { timeout: 120_000 }).toBe(true);
    expect(tutorRequests.slice(tutorBefore).join('\n')).toContain(CONTINUITY_MARKER);
  }, 400_000);

  it('with an open exercise the change requires «Non lo so» explicitly, records only that answer, and concurrent changes never leave two active sessions', async () => {
    const { id, sessionId } = await studying('Esercizio aperto');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;

    // A plain change is refused and records nothing.
    await expect(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true })).rejects.toMatchObject({ status: 409 });
    expect((await client.getExercise(id, exercise.exerciseId)).phase).toBe('awaiting_answer');

    // «Rispondo “Non lo so” e cambio nodo»: the explicit choice only, no perceived difficulty, the change completes at once.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true });
    const changed = await client.getProject(id);
    expect(active(changed).map((session) => session.nodeId)).toEqual(['subquery']);
    const view = await client.getExercise(id, exercise.exerciseId);
    expect(view).toMatchObject({ answer: { kind: 'dont_know' } });
    expect(JSON.stringify(view)).not.toMatch(/perceivedDifficulty"\s*:\s*"(easy|right|hard)/);

    // Two concurrent changes from the same version: either one wins, the other is stale; exactly one session is active.
    const version = changed.focus.activationVersion;
    const results = await Promise.allSettled([
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'joins', sessionId }),
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'joins', sessionId }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const settled = await client.getProject(id);
    expect(active(settled)).toHaveLength(1);
    expect(settled.focus.activationVersion).toBe(version + 1);
  }, 400_000);
});

describe('T14: node change against concurrent Tutor work and answers', () => {
  it('a Tutor turn still running when the node changes commits nothing late, and a message queued behind it stays queued in the suspended session', async () => {
    const { id, sessionId } = await studying('Azione tardiva');
    const progressBefore = JSON.stringify((await client.getProject(id)).learning ?? null);
    tutorGate = Promise.withResolvers<void>();
    const gate = tutorGate;
    const requestsBefore = tutorRequests.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBe(requestsBefore + 1);
    // The message waits behind the running turn.
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Messaggio non ancora letto' });
    const queued = async () => (await database.pool.query<{ delivery_status: string }>("SELECT delivery_status FROM tutor_entries WHERE session_id=$1 AND author='learner'", [sessionId])).rows.map((row) => row.delivery_status);
    expect(await queued()).toEqual(['queued']);

    // The change commits first; the turn answers afterwards and its action must have no effect on the old focus.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true });
    gate.resolve();
    tutorGate = null;
    await expect.poll(async () => (await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE session_id=$1', [sessionId])).rows.map((row) => row.status).every((status) => status !== 'accepted' && status !== 'running'), { timeout: 120_000 }).toBe(true);
    const tutorEntries = await database.pool.query("SELECT 1 FROM tutor_entries WHERE session_id=$1 AND author='tutor'", [sessionId]);
    expect(tutorEntries.rowCount).toBe(0);
    expect(await queued()).toEqual(['queued']);
    const after = await client.getProject(id);
    expect(active(after).map((session) => session.nodeId)).toEqual(['subquery']);
    expect(after.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'suspended' });
    expect(JSON.stringify(after.learning ?? null)).toBe(progressBefore);
  }, 400_000);

  it('a node change and the answer to the open exercise submitted together leave one answer, one evaluation and one active session', async () => {
    const { id, sessionId } = await studying('Risposta e cambio');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    // Either request may commit first: whichever wins, the outcome is one answer, one evaluation and at most one active session.
    await Promise.allSettled([
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true }),
      client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'dont_know' } }),
    ]);
    const settled = await client.getProject(id);
    expect(active(settled).length).toBeLessThanOrEqual(1);
    const answers = await database.pool.query("SELECT 1 FROM project_events WHERE project_id=$1 AND event_type='exercise_answer_submitted' AND data->>'exerciseId'=$2", [id, exercise.exerciseId]);
    expect(answers.rowCount).toBe(1);
    const evaluations = await database.pool.query("SELECT 1 FROM work_items WHERE exercise_id=$1 AND work_type='evaluate_exercise'", [exercise.exerciseId]);
    expect(evaluations.rowCount).toBe(1);
    expect((await client.getExercise(id, exercise.exerciseId))).toMatchObject({ answer: { kind: 'dont_know' } });
  }, 400_000);
});

describe('FIXT14: node change findings', () => {
  it('erasing the node a learner moved to leaves the exercise answered by the change on the node left', async () => {
    const { id, sessionId } = await studying('Cancella la destinazione');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    const destination = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');
    const evidences = () => database.pool.query('SELECT 1 FROM exercise_evidences WHERE exercise_id=$1', [exercise.exerciseId]).then((result) => result.rowCount);
    const evidenceBefore = await evidences();
    expect(evidenceBefore).toBeGreaterThan(0);

    await environment.runCli(['erase', '--session', destination.refs.sessionId!]);

    const after = await client.getProject(id);
    expect(after.focus.sessions.map((session) => session.sessionId)).toEqual([sessionId]);
    expect(await client.getExercise(id, exercise.exerciseId)).toMatchObject({ answer: { kind: 'dont_know' }, phase: 'evaluated' });
    expect(await evidences()).toBe(evidenceBefore);
  }, 400_000);

  it('a change that committed without ever starting the summary leaves a request the resumed Tutor settles before it speaks', async () => {
    const { id, sessionId } = await studying('Richiesta durevole');
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 120_000 }).toBeGreaterThan(0);
    const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1', [id])).rows[0]!.account_id;

    // The state a crash right after the commit leaves: suspended, no generation ever started.
    const switched = await activateLearningSession(database.pool, { accountId, projectId: id, commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true, now: new Date() });
    expect(switched.kind).toBe('completed');
    expect(await continuityCalls(id)).toBe(0);
    expect((await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount).toBe(1);

    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Eccomi di nuovo' });
    await expect.poll(() => tutorRequests.slice(requestsBefore).some((body) => body.includes('Eccomi di nuovo')), { timeout: 120_000 }).toBe(true);
    expect(tutorRequests.slice(requestsBefore).join('\n')).toContain(CONTINUITY_MARKER);
    expect(await continuityCalls(id)).toBe(1);
    expect((await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount).toBe(0);
  }, 400_000);

  it('a summary that fails twice is recorded as missing and closes its request: a later resume does not ask the provider again', async () => {
    const { id, sessionId } = await studying('Mancanza registrata');
    const opening = 'Spiegazione della mancanza registrata.';
    tutorScript.push({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: opening } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation?.entries ?? []), { timeout: 120_000 }).toContain(opening);
    summaryFault = { marker: opening, remaining: 2 };
    try {
      // The change succeeds at once and stays done although both summary attempts fail.
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true });
      expect(active(await client.getProject(id)).map((session) => session.nodeId)).toEqual(['subquery']);
      await expect.poll(() => continuityCalls(id), { timeout: 120_000 }).toBe(2);
      expect(summaryFault.remaining).toBe(0);
      expect(active(await client.getProject(id)).map((session) => session.nodeId)).toEqual(['subquery']);
      await expect.poll(async () => (await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount, { timeout: 120_000 }).toBe(0);
      const attempts = await database.pool.query<{ outcome: string }>("SELECT outcome FROM context_summary_attempts WHERE project_id=$1 AND kind='continuity'", [id]);
      expect(attempts.rows.map((row) => row.outcome)).toEqual(['failed', 'failed']);
    } finally {
      summaryFault = null;
    }

    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Di nuovo qui' });
    await expect.poll(() => tutorRequests.slice(requestsBefore).some((body) => body.includes('Di nuovo qui')), { timeout: 120_000 }).toBe(true);
    expect(tutorRequests.slice(requestsBefore).join('\n')).not.toContain(CONTINUITY_MARKER);
    expect(await continuityCalls(id)).toBe(2);
  }, 400_000);
});

describe('T16 acceptance: resuming a node brings back what was left half done, and a stale tab cannot write on the suspended node', () => {
  it('a session suspended during the perceived difficulty resumes with a separator, the same exercise and no re-administration; nothing leaks into the other node', async () => {
    const { id, sessionId } = await studying('Ripresa');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');

    // The learner leaves during the perceived difficulty: the outcome is not anticipated and nothing reaches node B.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true });
    const tutorOnB = tutorRequests.length;
    tutorScript.push({ name: 'ask', args: { conceptId: 'subquery', intent: 'Capire', presentation: { message: 'Cosa sai delle subquery?' }, response: { kind: 'free_text' } } });
    const onB = await client.getProject(id);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: onB.focus.activeSessionId!, expectedActivationVersion: 2, text: 'Parliamo di subquery' });
    await expect.poll(() => tutorRequests.slice(tutorOnB).some((body) => body.includes('Parliamo di subquery')), { timeout: 120_000 }).toBe(true);
    expect(tutorRequests.slice(tutorOnB).join('\n')).not.toContain(exercise.exerciseId);
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Una prova.');
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');

    // A normal reload of the active session adds no separator.
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Ripresa');

    // Resuming A: same session, a «Ripresa · in pausa dal …» separator, the interrupted difficulty first, no new administration.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const resumed = await client.getProject(id);
    expect(resumed.focus.activeSessionId).toBe(sessionId);
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 120_000 }).toContain('Ripresa · in pausa dal');
    expect((await client.getExercise(id, exercise.exerciseId)).phase).toBe('difficulty_pending');
    expect(resumed.exercises?.filter((entry) => entry.exerciseId !== exercise.exerciseId) ?? []).toHaveLength(0);
    expect(JSON.stringify(await client.getExercise(id, exercise.exerciseId))).not.toMatch(/"outcome"\s*:\s*"(correct|incorrect)/);
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');
    expect((await client.getProject(id)).exercises).toHaveLength(1);
  }, 400_000);

  it('a command prepared on the old focus is refused by activation version after another tab changed node, and leaves no effect', async () => {
    const { id, sessionId } = await studying('Due schede');
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 120_000 }).toBeGreaterThan(0);
    const before = JSON.stringify((await client.getProject(id)).conversation?.entries);

    // Tab 2 changes node while tab 1 still shows «joins» and sends: one activation and the stale message race; every order is checked.
    const results = await Promise.allSettled([
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true }),
      client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Scritto dalla scheda vecchia' }),
    ]);
    const settled = await client.getProject(id);
    expect(settled.focus.sessions.filter((session) => session.status === 'active')).toHaveLength(1);
    const sent = (entries: unknown) => JSON.stringify(entries).split('Scritto dalla scheda vecchia').length - 1;
    if (results[0].status === 'fulfilled' && results[1].status === 'fulfilled') {
      // The message committed on «joins» first (it does not change the activation version), then the change passed: the message is
      // on «joins», not on the node moved to, and the resumption of «joins» takes it as one message without a second copy.
      expect(sent(settled.conversation?.entries)).toBe(0);
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
      expect(sent((await client.getProject(id)).conversation?.entries)).toBe(1);
    } else if (results[0].status === 'fulfilled') {
      // The node changed first: the stale message is refused for its activation version and leaves nothing behind.
      expect(results[1]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
      expect(JSON.stringify(results[1].status === 'rejected' ? results[1].reason : null)).toMatch(/activation/i);
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
      expect(JSON.stringify((await client.getProject(id)).conversation?.entries)).not.toContain('Scritto dalla scheda vecchia');
    } else {
      // The message won: the change was refused as stale and the message stays on «joins».
      expect(results[0]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
      expect(JSON.stringify((await client.getProject(id)).conversation?.entries)).not.toBe(before);
    }

    // A command sent later from the stale tab is refused by activation version, not by a global sequence.
    const version = (await client.getProject(id)).focus.activationVersion;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'subquery', newChat: true }).catch(() => undefined);
    await expect(client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Ancora dalla scheda vecchia' })).rejects.toMatchObject({ status: 409 });
  }, 400_000);
});

describe('T16: resuming a node', () => {
  it('the first Tutor turn of a resumption is one short turn that takes every queued message, with the separator at the end of the conversation', async () => {
    const { id, sessionId } = await studying('Ripresa con coda');
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 120_000 }).toBeGreaterThan(0);
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 120_000 }).toBe('idle');
    tutorGate = Promise.withResolvers<void>();
    const gate = tutorGate;
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Primo messaggio' });
    await expect.poll(() => tutorRequests.slice(requestsBefore).some((body) => body.includes('Primo messaggio')), { timeout: 120_000 }).toBe(true);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Secondo in coda' });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Terzo in coda' });

    // The learner leaves while the turn is still running, and comes back before it answered.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', newChat: true });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    gate.resolve();
    tutorGate = null;

    const turns = () => database.pool.query<{ id: string; status: string; trigger_key: string | null }>('SELECT id, status, trigger_key FROM tutor_turns WHERE session_id=$1 ORDER BY started_at', [sessionId]);
    await expect.poll(async () => (await turns()).rows.filter((turn) => turn.trigger_key?.startsWith('resume:') && turn.status === 'completed').length, { timeout: 120_000 }).toBe(1);
    expect((await turns()).rows.filter((turn) => turn.status === 'accepted' || turn.status === 'running')).toHaveLength(0);
    const resumedRequest = tutorRequests.slice(requestsBefore).findLast((body) => body.includes('Secondo in coda'))!;
    expect(resumedRequest).toContain('Terzo in coda');
    expect(resumedRequest).toContain('ripresa');
    const entries = await database.pool.query<{ text: string; delivery_status: string; turn_id: string }>("SELECT text, delivery_status, turn_id FROM tutor_entries WHERE session_id=$1 AND author='learner' AND text LIKE '%in coda'", [sessionId]);
    expect(entries.rows.map((row) => row.delivery_status)).toEqual(['delivered', 'delivered']);
    expect(new Set(entries.rows.map((row) => row.turn_id)).size).toBe(1);

    const conversation = (await client.getProject(id)).conversation!;
    const separator = conversation.resumptions!.at(-1)!;
    expect(separator.label).toMatch(/^Ripresa · in pausa dal /);
    // The separator opens the resumption: after everything said before the break, before the first turn that follows it.
    const before = conversation.entries.filter((entry) => entry.seq < separator.seq).map((entry) => entry.text);
    expect(before).toContain('Primo messaggio');
    expect(conversation.entries.filter((entry) => entry.seq > separator.seq).some((entry) => entry.author === 'tutor')).toBe(true);
  }, 400_000);

  it('an outcome that arrives while the learner is elsewhere stays in its session and is commented on when it is resumed', async () => {
    const { id, sessionId } = await studying('Esito tardivo');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    const switched = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true });
    const otherSession = switched.refs.sessionId!;
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');

    // The outcome belongs to the suspended session: it does not reactivate it, does not speak in the active chat and does not reach its context.
    const view = await client.getProject(id);
    expect(view.focus.activeSessionId).toBe(otherSession);
    expect(view.focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');
    const requestsBefore = tutorRequests.length;
    tutorScript.push({ name: 'ask', args: { conceptId: 'subquery', intent: 'Capire', presentation: { message: 'Cosa sai delle subquery?' }, response: { kind: 'free_text' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId: otherSession, expectedActivationVersion: 2 });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBeGreaterThan(requestsBefore);
    expect(tutorRequests.slice(requestsBefore).join('\n')).not.toContain(poolItem.prompt);
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Una prova.');

    // Resumed: one turn comments the outcome, with the exercise not administered again.
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 120_000 }).toBe('idle');
    const resumedAt = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBeGreaterThan(resumedAt);
    expect(tutorRequests[resumedAt]).toContain('evento');
    expect(tutorRequests[resumedAt]).toContain(poolItem.prompt);
    expect(tutorRequests[resumedAt]).toContain('ripresa');
    await expect.poll(async () => (await database.pool.query("SELECT 1 FROM tutor_turns WHERE session_id=$1 AND trigger_key=$2 AND status='completed'", [sessionId, `outcome:${exercise.exerciseId}`])).rowCount, { timeout: 120_000 }).toBe(1);
    expect((await client.getProject(id)).exercises).toHaveLength(1);
    expect(await client.getExercise(id, exercise.exerciseId)).toMatchObject({ arrivedWhileAway: true });
  }, 400_000);
});

describe('FIXT16: the return of an outcome survives a second break', () => {
  it('the comment on an outcome that arrived while away is started again when the turn that carried it was closed by a second break', async () => {
    const { id, sessionId } = await studying('Esito superato');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    const switched = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId, newChat: true });
    const otherSession = switched.refs.sessionId!;
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');

    // The first resumption starts the comment, which waits at the provider; the learner leaves and comes back before it answers.
    tutorGate = Promise.withResolvers<void>();
    const gate = tutorGate;
    const requestsBefore = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    await expect.poll(() => tutorRequests.length, { timeout: 120_000 }).toBe(requestsBefore + 1);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 3, nodeId: 'subquery', sessionId: otherSession });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 4, nodeId: 'joins', sessionId });
    gate.resolve();
    tutorGate = null;

    const turns = () => database.pool.query<{ status: string; trigger_key: string }>("SELECT status, trigger_key FROM tutor_turns WHERE session_id=$1 AND trigger_key LIKE 'outcome:%' ORDER BY started_at", [sessionId]);
    await expect.poll(async () => (await turns()).rows.map((row) => row.status), { timeout: 120_000 }).toEqual(['failed', 'completed']);
    // The comment that was published carries the outcome as a structured fact, and the exercise was not administered again.
    const published = tutorRequests.slice(requestsBefore).findLast((body) => body.includes('evento') && body.includes(poolItem.prompt) && body.includes('ripresa'));
    expect(published).toBeDefined();
    const entries = await database.pool.query("SELECT 1 FROM tutor_entries WHERE session_id=$1 AND author='tutor' AND turn_id IN (SELECT id FROM tutor_turns WHERE trigger_key LIKE 'outcome:%')", [sessionId]);
    expect(entries.rowCount).toBe(1);
    expect((await client.getProject(id)).exercises).toHaveLength(1);

    // A comment that was published is not repeated at the next resumption.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 5, nodeId: 'subquery', sessionId: otherSession });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 6, nodeId: 'joins', sessionId });
    await expect.poll(async () => (await database.pool.query("SELECT 1 FROM tutor_turns WHERE session_id=$1 AND trigger_key LIKE 'resume:%' AND status='completed'", [sessionId])).rowCount, { timeout: 120_000 }).toBe(1);
    expect((await turns()).rows).toHaveLength(2);
  }, 400_000);
});

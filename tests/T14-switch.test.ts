// T14 API tests on the real path of a node change: first commit wins, pending facts stay with the suspended session.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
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
let summaryFailures = 0;
let summaryCalls = 0;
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

// A project with two independent nodes, a ready pool item on «joins», and an active session on «joins».
async function studying(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  return { id, sessionId: activation.refs.sessionId! };
}

const active = (snapshot: ProjectSnapshot) => snapshot.focus.sessions.filter((session) => session.status === 'active');

describe('T14: node change against concurrent Tutor work and answers', () => {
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
        if (input.model === 'summary') {
          summaryCalls += 1;
          if (summaryFailures > 0) {
            summaryFailures -= 1;
            response.writeHead(500, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ error: { message: 'summary down' } }));
            return;
          }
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
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a Tutor turn still running when the node changes commits nothing late, and a message queued behind it stays queued in the suspended session', async () => {
    const { id, sessionId } = await studying('Azione tardiva');
    const progressBefore = JSON.stringify((await client.getProject(id)).learning ?? null);
    tutorGate = Promise.withResolvers<void>();
    const gate = tutorGate;
    const requestsBefore = tutorRequests.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBe(requestsBefore + 1);
    // The message waits behind the running turn.
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Messaggio non ancora letto' });
    const queued = async () => (await database.pool.query<{ delivery_status: string }>("SELECT delivery_status FROM tutor_entries WHERE session_id=$1 AND author='learner'", [sessionId])).rows.map((row) => row.delivery_status);
    expect(await queued()).toEqual(['queued']);

    // The change commits first; the turn answers afterwards and its action must have no effect on the old focus.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    gate.resolve();
    tutorGate = null;
    await expect.poll(async () => (await database.pool.query<{ status: string }>("SELECT status FROM tutor_turns WHERE session_id=$1", [sessionId])).rows.map((row) => row.status).every((status) => status !== 'accepted' && status !== 'running'), { timeout: 30_000 }).toBe(true);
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
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    await Promise.allSettled([
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId }),
      client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'dont_know' } }),
    ]);
    const settled = await client.getProject(id);
    expect(active(settled).length).toBeLessThanOrEqual(1);
    const answers = await database.pool.query("SELECT 1 FROM project_events WHERE project_id=$1 AND type='exercise_answer_submitted' AND refs->>'exerciseId'=$2", [id, exercise.exerciseId]);
    expect(answers.rowCount).toBe(1);
    const evaluations = await database.pool.query("SELECT 1 FROM work_items WHERE exercise_id=$1 AND work_type='evaluate_exercise'", [exercise.exerciseId]);
    expect(evaluations.rowCount).toBe(1);
    expect((await client.getExercise(id, exercise.exerciseId))).toMatchObject({ answer: { kind: 'dont_know' } });
  }, 400_000);
});

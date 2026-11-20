// Review findings of T14: the answer written by a node change belongs to the node left, and the continuity summary is a durable
// request that the change leaves behind and the resumed Tutor settles.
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
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
let summaryFailures = 0;
let summaryCalls = 0;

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

describe('FIXT14: node change findings', () => {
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

  it('erasing the node a learner moved to leaves the exercise answered by the change on the node left', async () => {
    const { id, sessionId } = await studying('Cancella la destinazione');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    const destination = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId });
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
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1', [id])).rows[0]!.account_id;

    // The state a crash right after the commit leaves: suspended, no generation ever started.
    const callsBefore = summaryCalls;
    const switched = await activateLearningSession(database.pool, { accountId, projectId: id, commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', now: new Date() });
    expect(switched.kind).toBe('completed');
    expect(summaryCalls).toBe(callsBefore);
    expect((await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount).toBe(1);

    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Eccomi di nuovo' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(requestsBefore);
    expect(tutorRequests.slice(requestsBefore).join('\n')).toContain(CONTINUITY_MARKER);
    expect(summaryCalls).toBe(callsBefore + 1);
    expect((await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount).toBe(0);
  }, 400_000);

  it('a summary that fails twice is recorded as missing and closes its request: a later resume does not ask the provider again', async () => {
    const { id, sessionId } = await studying('Mancanza registrata');
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    const callsBefore = summaryCalls;
    summaryFailures = 2;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    await expect.poll(() => summaryCalls, { timeout: 30_000 }).toBe(callsBefore + 2);
    await expect.poll(async () => (await database.pool.query('SELECT 1 FROM continuity_summary_requests WHERE session_id=$1', [sessionId])).rowCount, { timeout: 30_000 }).toBe(0);
    const attempts = await database.pool.query<{ outcome: string }>("SELECT outcome FROM context_summary_attempts WHERE project_id=$1 AND kind='continuity'", [id]);
    expect(attempts.rows.map((row) => row.outcome)).toEqual(['failed', 'failed']);

    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'Di nuovo qui' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(requestsBefore);
    expect(tutorRequests.slice(requestsBefore).join('\n')).not.toContain(CONTINUITY_MARKER);
    expect(summaryCalls).toBe(callsBefore + 2);
  }, 400_000);
});

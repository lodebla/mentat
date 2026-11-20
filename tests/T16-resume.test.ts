// T16 API tests: what a resumed session brings back, and what a suspended session never receives.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
const performanceId = crypto.randomUUID();
const CONTINUITY_MARKER = 'CONTINUITA-T16';
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
let summaryFailures = 0;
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
  itemId: 't16-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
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


describe('T16: resuming a node', () => {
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't16@example.test', password: 'a-long-t16-password', birthYear: 1990 });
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

  it('the first Tutor turn of a resumption is one short turn that takes every queued message, with the separator at the end of the conversation', async () => {
    const { id, sessionId } = await studying('Ripresa con coda');
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    tutorGate = Promise.withResolvers<void>();
    const gate = tutorGate;
    const requestsBefore = tutorRequests.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Primo messaggio' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBe(requestsBefore + 1);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Secondo in coda' });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Terzo in coda' });

    // The learner leaves while the turn is still running, and comes back before it answered.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    gate.resolve();
    tutorGate = null;

    const turns = () => database.pool.query<{ id: string; status: string; trigger_key: string | null }>('SELECT id, status, trigger_key FROM tutor_turns WHERE session_id=$1 ORDER BY started_at', [sessionId]);
    await expect.poll(async () => (await turns()).rows.filter((turn) => turn.trigger_key?.startsWith('resume:') && turn.status === 'completed').length, { timeout: 30_000 }).toBe(1);
    expect((await turns()).rows.filter((turn) => turn.status === 'accepted' || turn.status === 'running')).toHaveLength(0);
    const resumedRequest = tutorRequests.slice(requestsBefore).findLast((body) => body.includes('Secondo in coda'))!;
    expect(resumedRequest).toContain('Terzo in coda');
    expect(resumedRequest).toContain('ripresa');
    const entries = await database.pool.query<{ text: string; delivery_status: string; turn_id: string }>("SELECT text, delivery_status, turn_id FROM tutor_entries WHERE session_id=$1 AND author='learner' AND text LIKE '%in coda'", [sessionId]);
    expect(entries.rows.map((row) => row.delivery_status)).toEqual(['delivered', 'delivered']);
    expect(new Set(entries.rows.map((row) => row.turn_id)).size).toBe(1);

    const conversation = (await client.getProject(id)).conversation!;
    const separator = conversation.resumptions!.at(-1)!;
    expect(separator.label).toMatch(/^Ripresa · sospesa il /);
    // The separator opens the resumption: after everything said before the break, before the first turn that follows it.
    const before = conversation.entries.filter((entry) => entry.seq < separator.seq).map((entry) => entry.text);
    expect(before).toContain('Primo messaggio');
    expect(conversation.entries.filter((entry) => entry.seq > separator.seq).some((entry) => entry.author === 'tutor')).toBe(true);
  }, 400_000);

  it('an outcome that arrives while the learner is elsewhere stays in its session and is commented on when it is resumed', async () => {
    const { id, sessionId } = await studying('Esito tardivo');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const exercise = (await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.')).exercises![0]!;
    const switched = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId });
    const otherSession = switched.refs.sessionId!;
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');

    // The outcome belongs to the suspended session: it does not reactivate it, does not speak in the active chat and does not reach its context.
    const view = await client.getProject(id);
    expect(view.focus.activeSessionId).toBe(otherSession);
    expect(view.focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');
    const requestsBefore = tutorRequests.length;
    tutorScript.push({ name: 'ask', args: { conceptId: 'subquery', intent: 'Capire', presentation: { message: 'Cosa sai delle subquery?' }, response: { kind: 'free_text' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId: otherSession, expectedActivationVersion: 2 });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(requestsBefore);
    expect(tutorRequests.slice(requestsBefore).join('\n')).not.toContain(poolItem.prompt);
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Una prova.');

    // Resumed: one turn comments the outcome, with the exercise not administered again.
    await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 30_000 }).toBe('idle');
    const resumedAt = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(resumedAt);
    expect(tutorRequests[resumedAt]).toContain('evento');
    expect(tutorRequests[resumedAt]).toContain(poolItem.prompt);
    expect(tutorRequests[resumedAt]).toContain('ripresa');
    await expect.poll(async () => (await database.pool.query("SELECT 1 FROM tutor_turns WHERE session_id=$1 AND trigger_key=$2 AND status='completed'", [sessionId, `outcome:${exercise.exerciseId}`])).rowCount, { timeout: 30_000 }).toBe(1);
    expect((await client.getProject(id)).exercises).toHaveLength(1);
    expect(await client.getExercise(id, exercise.exerciseId)).toMatchObject({ arrivedWhileAway: true });
  }, 400_000);
});

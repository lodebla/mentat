// Acceptance tests written by the orchestrator BEFORE the implementation of T14.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/T14.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: how «Rispondo “Non lo so” e cambio nodo» is expressed (here an extra
// `dontKnowExerciseId` on `activate_session`), which role/model writes the continuity summary (here
// `continuity_summary`, model `summary`, the T12 role) and where a missing summary is recorded.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const CONTINUITY_MARKER = 'CONTINUITA-T14';
const OPEN_QUESTION = 'Quale tabella sta a sinistra nella tua query?';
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

describe('T14 acceptance: changing node suspends the session with its pending facts and resumes it with a continuity summary', () => {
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
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('suspends immediately keeping the open question, resumes with a continuity summary, and still changes node when the summary fails twice', async () => {
    const { id, sessionId } = await studying('Continuità');
    tutorScript.push({ name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: OPEN_QUESTION }, response: { kind: 'free_text' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 30_000 }).toContain(OPEN_QUESTION);
    const progressBefore = JSON.stringify((await client.getProject(id)).learning ?? null);

    // No unanswered exercise: the change is immediate.
    const onB = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    const afterChange = await client.getProject(id);
    expect(active(afterChange).map((session) => session.nodeId)).toEqual(['subquery']);
    expect(afterChange.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'suspended', nodeId: 'joins' });
    // The unanswered ask stays with the suspended session; progress and availability are not touched by the change.
    expect(JSON.stringify(afterChange.learning ?? null)).toBe(progressBefore);
    await expect.poll(() => summaryCalls, { timeout: 30_000 }).toBeGreaterThan(0);

    // Resuming «joins»: the open question is still there and the Tutor gets the continuity summary.
    const tutorBefore = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const resumed = await client.getProject(id);
    expect(resumed.focus.activeSessionId).toBe(sessionId);
    expect(JSON.stringify(resumed.conversation)).toContain(OPEN_QUESTION);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 3, text: 'La tabella degli ordini' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(tutorBefore);
    expect(tutorRequests.slice(tutorBefore).join('\n')).toContain(CONTINUITY_MARKER);

    // Both summary attempts fail: the change still succeeds.
    summaryFailures = 2;
    const callsBefore = summaryCalls;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 3, nodeId: 'subquery', sessionId: onB.refs.sessionId! });
    expect(active(await client.getProject(id)).map((session) => session.nodeId)).toEqual(['subquery']);
    await expect.poll(() => summaryCalls - callsBefore, { timeout: 60_000 }).toBe(2);
    expect(active(await client.getProject(id)).map((session) => session.nodeId)).toEqual(['subquery']);
  }, 400_000);

  it('with an open exercise the change requires «Non lo so» explicitly, records only that answer, and concurrent changes never leave two active sessions', async () => {
    const { id, sessionId } = await studying('Esercizio aperto');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;

    // A plain change is refused and records nothing.
    await expect(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' })).rejects.toMatchObject({ status: 409 });
    expect((await client.getExercise(id, exercise.exerciseId)).phase).toBe('awaiting_answer');

    // «Rispondo “Non lo so” e cambio nodo»: the explicit choice only, no perceived difficulty, the change completes at once.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery', dontKnowExerciseId: exercise.exerciseId } as Parameters<MentatClient['activateSession']>[1]);
    const changed = await client.getProject(id);
    expect(active(changed).map((session) => session.nodeId)).toEqual(['subquery']);
    const view = await client.getExercise(id, exercise.exerciseId);
    expect(view).toMatchObject({ answer: { kind: 'dont_know' } });
    expect(JSON.stringify(view)).not.toMatch(/perceivedDifficulty"\s*:\s*"(easy|right|hard)/);

    // Two concurrent changes from the same version: one wins, the other is stale; exactly one session is active.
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

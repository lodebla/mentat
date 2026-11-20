// Acceptance tests written by the orchestrator BEFORE the implementation of T16.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/T16.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Unknown at writing time, to be adapted: how the «Ripresa · sospesa il …» separator is represented (here searched as
// text in the resumed conversation) and the conflict type of a command superseded by a focus change (here 409 with
// `activation` in the body). Harness copied from tests/T14-acceptance.test.ts.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const CONTINUITY_MARKER = 'CONTINUITA-T16';
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
let summaryFailures = 0;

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


describe('T16 acceptance: resuming a node brings back what was left half done, and a stale tab cannot write on the suspended node', () => {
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
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a session suspended during the perceived difficulty resumes with a separator, the same exercise and no re-administration; nothing leaks into the other node', async () => {
    const { id, sessionId } = await studying('Ripresa');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Exercise missing.');
    const exercise = administered.exercises![0]!;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');

    // The learner leaves during the perceived difficulty: the outcome is not anticipated and nothing reaches node B.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' });
    const tutorOnB = tutorRequests.length;
    tutorScript.push({ name: 'ask', args: { conceptId: 'subquery', intent: 'Capire', presentation: { message: 'Cosa sai delle subquery?' }, response: { kind: 'free_text' } } });
    const onB = await client.getProject(id);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: onB.focus.activeSessionId!, expectedActivationVersion: 2, text: 'Parliamo di subquery' });
    await expect.poll(() => tutorRequests.length, { timeout: 30_000 }).toBeGreaterThan(tutorOnB);
    expect(tutorRequests.slice(tutorOnB).join('\n')).not.toContain(exercise.exerciseId);
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Una prova.');
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)?.status).toBe('suspended');

    // A normal reload of the active session adds no separator.
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Ripresa');

    // Resuming A: same session, a «Ripresa · sospesa il …» separator, the interrupted difficulty first, no new administration.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'joins', sessionId });
    const resumed = await client.getProject(id);
    expect(resumed.focus.activeSessionId).toBe(sessionId);
    await expect.poll(async () => JSON.stringify((await client.getProject(id)).conversation), { timeout: 30_000 }).toContain('Ripresa · sospesa il');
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
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.length ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
    const before = JSON.stringify((await client.getProject(id)).conversation?.entries);

    // Tab 2 changes node while tab 1 still shows «joins» and sends: one activation and the stale message race.
    const results = await Promise.allSettled([
      client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'subquery' }),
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
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version, nodeId: 'subquery' }).catch(() => undefined);
    await expect(client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Ancora dalla scheda vecchia' })).rejects.toMatchObject({ status: 409 });
  }, 400_000);
});

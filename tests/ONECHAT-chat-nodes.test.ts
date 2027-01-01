// ONECHAT: a study chat is no longer tied to one node. Choosing another node moves the active chat there (a section of its log starts),
// under the access rules of a node change: the activation version, the access of the node, the unanswered exercise. The Tutor can move it
// too (`open_node`), on a node the learner could open without confirming. «Nuova chat» suspends the active chat and starts another. A
// question covers its targets only when the learner replies in the same section. A study turn after a review knows how it went (`ripasso`),
// and the history tools reach the review's results.
// Seam: public API with real Postgres, web and worker, a controlled HTTP provider whose Tutor requests are recorded and scripted;
// coverage read from the facts (`coverage: 'recorded'`); the days pass on an injected clock.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, listSessions, readHistory, type DatabaseConnection } from '../packages/db/src/index';
import { suspendedStudySession } from '../apps/web/app/session-choice';
import { dataExportCategories } from '../packages/db/src/data-export-categories';
import { readLimits } from '../packages/instance/src/limits';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, tutorRequestContext, tutorTurnDone, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedTool = { name: string; args: object; hold?: Promise<void> };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content?: string | { text?: string }[] | null }[] };
type TutorCall = { message: string; node: string; context: Record<string, unknown>; tools: string[] };
type ContextEntry = { author: string; text: string; nodeId?: string };

// basi (b1, b2) ← joins (t1) ← report (r1); subquery (s1) stands alone.
const CONCEPTS = [
  { id: 'basi', title: 'Basi di SQL', estimatedMinutes: 30, prerequisiteIds: [] },
  { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basi'] },
  { id: 'report', title: 'Report', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] },
];
const TARGETS = [
  { id: 'b1', conceptId: 'basi', revision: '1', statement: 'Scrivere una SELECT con WHERE', requiredLevel: 2 },
  { id: 'b2', conceptId: 'basi', revision: '1', statement: 'Ordinare con ORDER BY', requiredLevel: 2 },
  { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una LEFT JOIN', requiredLevel: 2 },
  { id: 'r1', conceptId: 'report', revision: '1', statement: 'Comporre un report', requiredLevel: 2 },
  { id: 's1', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 },
];
const performanceId = randomUUID();
const EMAIL = 'onechat@example.test';
const PASSWORD = 'a-long-onechat-password';
const DAY = 86_400_000;

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
// The scripted Tutor steps, each for the requests whose turn answers the learner message `when` ('' for a turn that answers none): any
// other request explains its node without declaring a target.
const tutorScript: (ScriptedTool & { when: string })[] = [];
const tutorCalls: TutorCall[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const text = (content: string | { text?: string }[] | null | undefined) => typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');
const entriesOf = (context: Record<string, unknown>) => (context.conversation as { entries: ContextEntry[] }).entries;
const explain = (conceptId: string, message: string, targetIds: string[] = []): ScriptedTool =>
  ({ name: 'explain', args: { conceptId, intent: 'Spiegare', presentation: { message }, ...(targetIds.length ? { targetIds } : {}) } });
const ask = (conceptId: string, targetIds: string[], message: string): ScriptedTool =>
  ({ name: 'ask', args: { conceptId, intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' }, targetIds } });
// TUTOR12: on a node not learned, the Tutor opens another one on the learner's request, whose words it quotes (`learnerRequest`).
const openNode = (conceptId: string, message: string, quote?: string): ScriptedTool => ({ name: 'open_node', args: { conceptId, message, ...quote ? { learnerRequest: { quote } } : {} } });

/** The learner message a Tutor turn answers: the last entry of its conversation when the learner wrote it; '' for an opening or a return. */
function turnMessage(context: Record<string, unknown>): string {
  if ('evento' in context) return '';
  const last = entriesOf(context).at(-1);
  return last?.author === 'learner' ? last.text : '';
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    const last = text(input.messages.findLast((message) => message.role === 'user')?.content);
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(last) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number; draft?: object } : {};
    let output: unknown;
    if (input.model === 'tutor') {
      const context = tutorRequestContext(body);
      const message = turnMessage(context);
      const node = (context.node as { concept: { id: string } }).concept.id;
      const index = tutorScript.findIndex((step) => step.when === message);
      const next = index >= 0 ? tutorScript.splice(index, 1)[0]! : explain(node, `Ecco un esempio su ${node}.`);
      name = next.name;
      output = next.args;
      tutorCalls.push({ message, node, context, tools: input.tools.map((tool) => tool.function.name) });
      // A held step keeps its turn running until the test releases it.
      if (next.hold) await next.hold;
    } else if (name === 'propose_roadmap') {
      output = { version: '1', concepts: CONCEPTS, targets: TARGETS, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: CONCEPTS.map(({ id }) => id) }] };
    } else if (name === 'submit_exercise_draft') {
      const targetId = preparation.targetId ?? 'b1';
      output = { item: {
        itemId: preparation.itemId ?? `onechat-${++generated}`, knowledgeTarget: targetId, targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: preparation.level ?? 2, type: 'completion',
        prompt: `Quale clausola filtra le righe? (${targetId} ${++generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['WHERE'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'WHERE', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'onechat', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"onechat","object":"chat.completion.chunk","created":1,"model":"onechat","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

/** A project with the approved roadmap and its background preparations settled. */
async function approvedProject(topic: string): Promise<string> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'SQL', expectedCapabilities: 'Scrivere query' } })).projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version! });
  await expect.poll(async () => {
    const preparations = (await client.getProject(id)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  return id;
}

/** The Tutor opens the section the chat is on now (the client's `start_tutor` on an empty section); the context of that turn. */
async function openSection(id: string, sessionId: string): Promise<Record<string, unknown>> {
  const before = tutorCalls.length;
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion });
  await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
  await tutorTurnDone(client, id);
  return tutorCalls[before]!.context;
}

/** `activate_session` on `nodeId` with the current activation version; the receipt's references. */
async function choose(id: string, nodeId: string, extra: { sessionId?: string; newChat?: true; access?: 'learner_request'; dontKnowExerciseId?: string } = {}) {
  const { activationVersion } = (await client.getProject(id)).focus;
  return (await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId, ...extra })).refs as { sessionId: string; previousSessionId?: string };
}

/** One learner message and the Tutor's settled reply; the context of the turn's first request. */
async function say(id: string, sessionId: string, words: string, script: readonly ScriptedTool[] = []): Promise<Record<string, unknown>> {
  tutorScript.push(...script.map((step) => ({ ...step, when: words })));
  const before = tutorCalls.length;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: words });
  await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === words), { timeout: 120_000 }).toBe(true);
  await tutorTurnDone(client, id);
  return tutorCalls.slice(before).find((call) => call.message === words)!.context;
}

/** Answers an open exercise with the item's accepted answer and closes it; the return turn of the active study chat settles. */
async function answerRight(id: string, exerciseId: string): Promise<void> {
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'WHERE' }] } } });
  await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  await tutorTurnDone(client, id);
}

describe('ONECHAT: one study chat across the nodes of the map', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, coverage: 'recorded', clock: { now: () => new Date(now) } });
    database = createDatabase(environment.databaseUrl, 2);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 600_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  it('moves the active chat to the node the learner chooses, under the rules of a node change, in a new section', async () => {
    const id = await approvedProject('Una chat, più nodi');
    const sessionId = (await choose(id, 'basi')).sessionId;
    await openSection(id, sessionId);
    // A question on b2 the learner leaves unanswered in this section.
    await say(id, sessionId, 'Ciao.', [ask('basi', ['b2'], 'Che cosa fa ORDER BY?')]);
    const version = (await client.getProject(id)).focus.activationVersion;

    // The rules of a node change: a stale version, a node blocked by its prerequisites, the node the chat is already on.
    await expect(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: version - 1, nodeId: 'subquery' })).rejects.toMatchObject({ status: 409 });
    await expect(choose(id, 'report')).rejects.toMatchObject({ status: 409, details: { conflictType: 'not_recommended' } });
    await expect(choose(id, 'basi')).rejects.toMatchObject({ status: 409, details: { conflictType: 'session_already_active' } });
    expect((await client.getProject(id)).focus).toMatchObject({ activeSessionId: sessionId, activationVersion: version });

    // The move: the same session, now on «subquery», nothing suspended; its log divided in two sections.
    const moved = await choose(id, 'subquery');
    expect(moved).toEqual({ projectId: id, sessionId });
    const snapshot = await client.getProject(id);
    expect(snapshot.focus).toMatchObject({ activeSessionId: sessionId, activationVersion: version + 1 });
    expect(snapshot.focus.sessions.filter((session) => session.kind === 'study')).toEqual([expect.objectContaining({ sessionId, nodeId: 'subquery', nodes: ['basi', 'subquery'], status: 'active' })]);
    const conversation = snapshot.conversation!;
    expect(conversation.sections).toEqual([{ seq: 0, nodeId: 'basi' }, { seq: expect.any(Number), nodeId: 'subquery', by: 'learner' }]);
    expect(conversation.entries.length).toBeGreaterThan(0);
    expect(conversation.entries.every((entry) => entry.nodeId === 'basi' && entry.seq < conversation.sections![1]!.seq)).toBe(true);

    // The new section opens with the Tutor of «subquery», which knows where the chat came from and reads the earlier section by its node.
    const opening = await openSection(id, sessionId);
    expect(opening).toMatchObject({ node: { concept: { id: 'subquery' } }, cambioNodo: { daNodo: 'basi', da: 'learner' } });
    expect(entriesOf(opening).every((entry) => entry.nodeId === 'basi')).toBe(true);
    expect(opening.conversation).not.toHaveProperty('sections');
    await expect(client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version + 1 }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'tutor_already_started' } });
    // The active node's entries carry no node in the context; the first turn of the section was the only one told of the change.
    const following = await say(id, sessionId, 'Per data, direi.');
    expect(following).not.toHaveProperty('cambioNodo');
    expect(entriesOf(following).filter((entry) => entry.nodeId === undefined).map((entry) => entry.text)).toContain('Per data, direi.');

    // D27 across sections: the learner wrote after the question on b2, but in another section: b2 is not covered.
    await choose(id, 'basi');
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 'b2' })).rejects.toMatchObject({ status: 409, details: { conflictType: 'target_not_covered' } });
    expect((await client.getProject(id)).conversation!.sections!.map(({ nodeId }) => nodeId)).toEqual(['basi', 'subquery', 'basi']);

    // An unanswered exercise holds the chat on its node, as it held a session; «Non lo so» moves it, and the exercise keeps its node.
    await openSection(id, sessionId);
    await say(id, sessionId, 'Spiegami WHERE.', [explain('basi', 'WHERE filtra le righe.', ['b1'])]);
    // Already passed at level 1: the exercise is the level-2 item the controlled generator writes.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 'b1' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    await expect(choose(id, 'subquery')).rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required' } });
    expect(await choose(id, 'subquery', { dontKnowExerciseId: exerciseId })).toEqual({ projectId: id, sessionId });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await tutorTurnDone(client, id);
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ targetId: 'b1', sessionId });
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'subquery', nodes: ['basi', 'subquery', 'basi', 'subquery'] });
    // Left behind (decision of the orchestrator): the outcome is «da vedere» on «basi», and the section on «subquery» gets no return turn.
    const returnTurns = async () => (await database.pool.query('SELECT status FROM tutor_turns WHERE exercise_id = $1', [exerciseId])).rows;
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)?.outcomesToSee).toEqual([exerciseId]);
    expect(await returnTurns()).toEqual([]);
    // Back on «basi», the Tutor's comment of that outcome opens the section, and the mark goes.
    await choose(id, 'basi');
    await expect.poll(returnTurns, { timeout: 60_000 }).toEqual([expect.objectContaining({ status: expect.any(String) })]);
    await tutorTurnDone(client, id);
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)).not.toHaveProperty('outcomesToSee');
  }, 900_000);

  it('starts a new chat on «Nuova chat», and choosing a node with no chat active resumes the chat suspended there', async () => {
    const id = await approvedProject('Più chat');
    const first = (await choose(id, 'basi')).sessionId;
    await openSection(id, first);
    await choose(id, 'subquery');
    // «Nuova chat»: the active chat is suspended where it is, on «subquery», and a new one starts.
    const second = await choose(id, 'subquery', { newChat: true });
    expect(second).toEqual({ projectId: id, sessionId: expect.any(String), previousSessionId: first });
    expect(second.sessionId).not.toBe(first);
    const sessions = (await client.getProject(id)).focus.sessions;
    expect(sessions.find((session) => session.sessionId === first)).toMatchObject({ status: 'suspended', nodeId: 'subquery', nodes: ['basi', 'subquery'] });
    expect(sessions.find((session) => session.sessionId === second.sessionId)).toMatchObject({ status: 'active', nodeId: 'subquery' });
    expect(sessions.find((session) => session.sessionId === second.sessionId)).not.toHaveProperty('nodes');
    await expect(client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, nodeId: 'basi', sessionId: first, newChat: true }))
      .rejects.toMatchObject({ status: 400 });
    // A suspended chat resumes on its current node, suspending the active one.
    await openSection(id, second.sessionId);
    expect(await choose(id, 'subquery', { sessionId: first })).toEqual({ projectId: id, sessionId: first, previousSessionId: second.sessionId });
    await expect(choose(id, 'basi', { sessionId: second.sessionId })).rejects.toMatchObject({ status: 409, details: { conflictType: 'session_not_resumable' } });
    // No chat active («Metti in pausa»): choosing a node resumes a chat suspended there, never a new one. The client picks it
    // (`suspendedStudySession`, the latest; here both paused at the same instant of the test clock) and resumes it by id.
    await client.endSession(id, { commandId: newCommandId(), sessionId: first, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion });
    expect((await client.getProject(id)).focus.activeSessionId).toBeNull();
    const resumed = suspendedStudySession((await client.getProject(id)).focus.sessions, 'subquery')!;
    expect([first, second.sessionId]).toContain(resumed.sessionId);
    expect(await choose(id, 'subquery', { sessionId: resumed.sessionId })).toEqual({ projectId: id, sessionId: resumed.sessionId });
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === resumed.sessionId)).toMatchObject({ status: 'active', nodeId: 'subquery' });
    expect((await client.getProject(id)).focus.sessions.filter((session) => session.kind === 'study')).toHaveLength(2);
  }, 900_000);

  it('lets the Tutor open an available node, which moves the chat, and refuses a node blocked by its prerequisites', async () => {
    const id = await approvedProject('Il Tutor apre un nodo');
    const sessionId = (await choose(id, 'basi')).sessionId;
    const opening = await openSection(id, sessionId);
    expect(tutorCalls.at(-1)!.tools).toContain('open_node');
    expect(opening).not.toHaveProperty('cambioNodo');

    // Blocked: the refusal goes back to the Tutor, which answers within the turn; the chat stays where it is.
    const before = tutorCalls.length;
    await say(id, sessionId, 'Facciamo il report?', [openNode('report', 'Apro il report.'), explain('basi', 'Il report richiede prima le join: puoi aprirlo dalla mappa.')]);
    expect(tutorCalls.length - before).toBe(2);
    let snapshot = await client.getProject(id);
    expect(snapshot.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'basi' });
    expect(JSON.stringify(snapshot.conversation)).not.toContain('Apro il report.');
    expect(snapshot.conversation).not.toHaveProperty('sections');

    // A real quote of another person's request is not a request from the learner.
    await say(id, sessionId, 'Il collega chiede «Possiamo fare le subquery?». Io resto qui.', [
      openNode('subquery', 'Cambiamo subito.', 'Possiamo fare le subquery?'), explain('basi', 'Rimaniamo sulle basi.'),
    ]);
    snapshot = await client.getProject(id);
    expect(snapshot.conversation!.entries.at(-1)?.text).toBe('Rimaniamo sulle basi.');
    expect(snapshot.conversation).not.toHaveProperty('sections');

    // Available: the announcement ends the section of «basi», and the chat is on «subquery», moved by the Tutor.
    const version = snapshot.focus.activationVersion;
    await say(id, sessionId, 'Possiamo fare le subquery?', [openNode('subquery', 'Passiamo alle subquery: ti servono per i report.', 'Possiamo fare le subquery?')]);
    snapshot = await client.getProject(id);
    expect(snapshot.focus).toMatchObject({ activeSessionId: sessionId, activationVersion: version + 1 });
    expect(snapshot.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'subquery', nodes: ['basi', 'subquery'] });
    const announcement = snapshot.conversation!.entries.at(-1)!;
    expect(announcement).toMatchObject({ author: 'tutor', action: 'open_node', nodeId: 'basi', text: 'Passiamo alle subquery: ti servono per i report.' });
    expect(snapshot.conversation!.sections).toEqual([{ seq: 0, nodeId: 'basi' }, { seq: expect.any(Number), nodeId: 'subquery', by: 'tutor' }]);
    expect(snapshot.conversation!.sections![1]!.seq).toBeGreaterThan(announcement.seq);
    expect(snapshot.conversation).not.toHaveProperty('turnId');
    // Exercises and the Tutor's next turn follow the chat: «subquery» opens, told the Tutor moved it. From that opening, with nothing
    // done by the learner since the change, the Tutor may not move the chat again: refused, it works on «subquery». «subquery» is
    // learned (a seeded pass at its required level, no evaluation in this section): only the idle section refuses, not TUTOR12's rule.
    const calls = tutorCalls.length;
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 's1', level: 2, at: now });
    tutorScript.push({ ...openNode('basi', 'Torniamo alle basi.'), when: '' }, { ...explain('subquery', 'Partiamo dalle subquery.'), when: '' });
    expect(await openSection(id, sessionId)).toMatchObject({ node: { concept: { id: 'subquery' } }, cambioNodo: { daNodo: 'basi', da: 'tutor' } });
    expect(tutorCalls.length - calls).toBe(2);
    snapshot = await client.getProject(id);
    expect(snapshot.focus).toMatchObject({ activationVersion: version + 1 });
    expect(snapshot.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'subquery', nodes: ['basi', 'subquery'] });
    expect(JSON.stringify(snapshot.conversation)).not.toContain('Torniamo alle basi.');
    // The learner's export: the node changes in the structured conversation, a heading per section in the Markdown.
    const connection = await database.pool.connect();
    try {
      await connection.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY');
      const accountId = (await connection.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
      const categories = dataExportCategories();
      const conversations = [] as { sessionId: string; sections?: unknown; entries: { text: string; nodeId?: string }[] }[];
      for await (const record of categories.find((category) => category.id === 'conversations')!.records({ client: connection, accountId })) conversations.push(record as typeof conversations[number]);
      const exported = conversations.find((record) => record.sessionId === sessionId)!;
      expect(exported.sections).toEqual([{ seq: 0, nodeId: 'basi' }, { seq: expect.any(Number), nodeId: 'subquery', by: 'tutor' }]);
      expect(exported.entries.find((entry) => entry.text === 'Passiamo alle subquery: ti servono per i report.')).toMatchObject({ nodeId: 'basi' });
      let markdown = '';
      for await (const file of categories.find((category) => category.id === 'sessions')!.files!({ client: connection, accountId })) {
        if (file.path.at(-1) === `${sessionId}.md`) for await (const chunk of file.chunks) markdown += chunk.toString();
      }
      expect(markdown.indexOf('## Nodo `basi`')).toBeGreaterThan(0);
      expect(markdown.indexOf('## Nodo `subquery` — aperto dal Tutor')).toBeGreaterThan(markdown.indexOf('Passiamo alle subquery: ti servono per i report.'));
    } finally {
      await connection.query('ROLLBACK');
      connection.release();
    }
  }, 900_000);

  it('comments an outcome left on a node when the Tutor brings the chat back there', async () => {
    const id = await approvedProject('Il Tutor riporta la chat');
    const sessionId = (await choose(id, 'basi')).sessionId;
    await openSection(id, sessionId);
    await say(id, sessionId, 'Spiegami WHERE.', [explain('basi', 'WHERE filtra le righe.', ['b1'])]);
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 'b1' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    await choose(id, 'subquery', { dontKnowExerciseId: exerciseId });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await tutorTurnDone(client, id);
    const returnTurns = async () => (await database.pool.query('SELECT status FROM tutor_turns WHERE exercise_id = $1', [exerciseId])).rows;
    expect(await returnTurns()).toEqual([]);
    // The evaluation of the exercise left on «basi» is no activity of the learner in the section of «subquery»: from its opening the
    // Tutor may not move the chat (refused, the chat stays). «subquery» is learned: only the idle section refuses.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 's1', level: 2, at: now });
    tutorScript.push({ ...openNode('basi', 'Torniamo subito alle basi.'), when: '' }, { ...explain('subquery', 'Partiamo dalle subquery.'), when: '' });
    await openSection(id, sessionId);
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'subquery', nodes: ['basi', 'subquery'] });
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Torniamo subito alle basi.');
    // The Tutor brings the chat back to «basi» after a learner message: the move is committed at the new version, then the outcome left
    // there is commented by a return turn that completes.
    await say(id, sessionId, 'Torniamo a WHERE?', [openNode('basi', 'Torniamo alle basi.', 'Torniamo a WHERE?')]);
    await expect.poll(returnTurns, { timeout: 60_000 }).toEqual([{ status: 'completed' }]);
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ nodeId: 'basi', nodes: ['basi', 'subquery', 'basi'] });
    expect((await client.getProject(id)).focus.sessions.find((session) => session.sessionId === sessionId)).not.toHaveProperty('outcomesToSee');
  }, 900_000);

  it('keeps a message queued during a move with the node it was written on, and the next section reads it with that node', async () => {
    const id = await approvedProject('Coda e spostamento');
    const sessionId = (await choose(id, 'basi')).sessionId;
    await openSection(id, sessionId);
    // A Tutor turn runs on «basi»; the learner writes again (queued behind it), then moves the chat while the turn runs.
    const held = Promise.withResolvers<void>();
    tutorScript.push({ ...explain('basi', 'Risposta lenta.'), when: 'Prima domanda', hold: held.promise });
    const before = tutorCalls.length;
    const version = (await client.getProject(id)).focus.activationVersion;
    const first = await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'Prima domanda' });
    await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === 'Prima domanda'), { timeout: 120_000 }).toBe(true);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version, text: 'In coda' });
    const queued = () => client.getProject(id).then((snapshot) => snapshot.conversation!.entries.find((entry) => entry.text === 'In coda'));
    expect(await queued()).toMatchObject({ delivery: 'queued', nodeId: 'basi' });
    expect(await choose(id, 'subquery')).toEqual({ projectId: id, sessionId });
    held.resolve();
    // The turn the move cut short wrote nothing; the queued message keeps «basi» and is the next section's first learner entry.
    await tutorTurnDone(client, id);
    expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Risposta lenta.');
    expect(await queued()).toMatchObject({ nodeId: 'basi' });
    // Even with the current activation, the old section's interrupted turn is not the failure of the new one.
    await expect(client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version + 1, failedTurnId: first.refs.turnId! }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'tutor_turn_changed' } });
    const opening = tutorCalls.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: version + 1 }).catch(() => undefined);
    await expect.poll(() => tutorCalls.slice(opening).some((call) => call.node === 'subquery'), { timeout: 120_000 }).toBe(true);
    await tutorTurnDone(client, id);
    const turn = tutorCalls.slice(opening).find((call) => call.node === 'subquery')!;
    expect(entriesOf(turn.context).find((entry) => entry.text === 'In coda')).toMatchObject({ author: 'learner', nodeId: 'basi' });
    expect(await queued()).toMatchObject({ delivery: 'delivered', nodeId: 'basi' });
  }, 900_000);

  it('leaves a «Riformula» choice to the section it was written in: no rephrasing of a later section, back on the same node too', async () => {
    const id = await approvedProject('Riformula tra sezioni');
    const sessionId = (await choose(id, 'basi')).sessionId;
    await openSection(id, sessionId);
    await say(id, sessionId, 'Spiegami WHERE.', [explain('basi', 'WHERE filtra le righe.')]);
    const original = (await client.getProject(id)).conversation!.entries.at(-1)!;
    expect(original).toMatchObject({ author: 'tutor', text: 'WHERE filtra le righe.' });
    const rephrase = async (choice: 'shorter' | 'example' | 'detailed') => client.rephraseTutorEntry(id, {
      commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, entryId: original.entryId, choice });
    const lastTutorEntry = async () => (await client.getProject(id)).conversation!.entries.findLast((entry) => entry.author === 'tutor')!;
    const callFor = async (message: string, from: number) => {
      await expect.poll(() => tutorCalls.slice(from).some((call) => call.message === message), { timeout: 120_000 }).toBe(true);
      return tutorCalls.slice(from).find((call) => call.message === message)!;
    };

    const cut = Promise.withResolvers<void>();
    tutorScript.push({ ...explain('basi', 'Riformulata lenta.'), when: '↻ più breve', hold: cut.promise });
    let before = tutorCalls.length;
    await rephrase('shorter');
    expect((await callFor('↻ più breve', before)).context).toMatchObject({ richiesta_riformulazione: { scelta: 'più breve', messaggioOriginale: 'WHERE filtra le righe.' } });
    await choose(id, 'subquery');
    await choose(id, 'basi');
    cut.resolve();
    await tutorTurnDone(client, id);
    expect(await openSection(id, sessionId)).not.toHaveProperty('richiesta_riformulazione');
    let snapshot = (await client.getProject(id)).conversation!;
    expect(snapshot.sections!.map(({ nodeId }) => nodeId)).toEqual(['basi', 'subquery', 'basi']);
    expect(JSON.stringify(snapshot)).not.toContain('Riformulata lenta.');
    expect(await lastTutorEntry()).not.toHaveProperty('rephraseOf');

    const held = Promise.withResolvers<void>();
    tutorScript.push({ ...explain('basi', 'Risposta lenta.'), when: 'Prima domanda', hold: held.promise });
    before = tutorCalls.length;
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: 'Prima domanda' });
    await callFor('Prima domanda', before);
    await rephrase('example');
    const choice = async () => (await client.getProject(id)).conversation!.entries.find((entry) => entry.text === '↻ con un esempio')!;
    expect(await choice()).toMatchObject({ author: 'learner', delivery: 'queued', nodeId: 'basi', choice: 'example', rephraseOf: original.entryId });
    await choose(id, 'subquery');
    held.resolve();
    await tutorTurnDone(client, id);
    const taking = await openSection(id, sessionId);
    expect(taking).not.toHaveProperty('richiesta_riformulazione');
    expect(entriesOf(taking).find((entry) => entry.text === '↻ con un esempio')).toMatchObject({ author: 'learner', nodeId: 'basi' });
    snapshot = (await client.getProject(id)).conversation!;
    const taken = await choice();
    expect(taken).toMatchObject({ delivery: 'delivered', nodeId: 'basi', choice: 'example', rephraseOf: original.entryId });
    expect(taken.seq).toBeLessThan(snapshot.sections!.at(-1)!.seq);
    expect(await lastTutorEntry()).not.toHaveProperty('rephraseOf');

    before = tutorCalls.length;
    await rephrase('detailed');
    const redo = await callFor('↻ più dettagliata', before);
    await tutorTurnDone(client, id);
    expect(redo.context).toMatchObject({ richiesta_riformulazione: { scelta: 'più dettagliata', messaggioOriginale: 'WHERE filtra le righe.' } });
    expect(await lastTutorEntry()).toMatchObject({ rephraseOf: original.entryId });
  }, 900_000);

  it('tells a study chat how the review ended since the Tutor last wrote, and the history tools reach its results', async () => {
    const id = await approvedProject('Ripasso e chat');
    const sessionId = (await choose(id, 'basi')).sessionId;
    await openSection(id, sessionId);
    // b1 learned through a real study exercise at its required level, with a second ready item for the review to come.
    const preparation = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 'b1', level: 2 });
    await expect.poll(async () => (await client.getProject(id)).exercisePreparations?.some((entry) => entry.workId === preparation.workId && entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    await answerRight(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 'b1' }));
    await travel(30);

    // The day's review, a separate session: its trial on b1 answered right, then closed.
    const receipt = await client.startReview(id, { commandId: newCommandId(), expectedPlanVersion: (await client.getReviewPlan()).version });
    const reviewSessionId = receipt.refs.sessionId!;
    const reviewId = receipt.refs.reviewId!;
    for (;;) {
      const snapshot = await client.getProject(id);
      if (snapshot.review!.status === 'completed') break;
      const open = (snapshot.exercises ?? []).find((entry) => entry.sessionId === reviewSessionId && entry.phase === 'awaiting_answer');
      if (open) await answerRight(id, open.exerciseId);
      else await client.nextReview(id, { commandId: newCommandId(), reviewId, expectedVersion: snapshot.review!.version });
    }

    // Back to the study chat: its first turn reads the review's report; the next one no longer does.
    const before = tutorCalls.length;
    await choose(id, 'basi', { sessionId });
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
    await tutorTurnDone(client, id);
    expect(tutorCalls[before]!.context.ripasso).toEqual({ data: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
      obiettivi: [{ targetId: 'b1', enunciato: 'Scrivere una SELECT con WHERE', livello: expect.any(Number), esito: 'Corretta' }] });
    expect(await say(id, sessionId, 'Andiamo avanti.')).not.toHaveProperty('ripasso');

    // From the study chat the Tutor's history tools list the review session and read its outcome.
    const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
    const caller = { accountId, projectId: id, limits: readLimits().history };
    const listed = await listSessions(database.pool, caller, {});
    expect('sessions' in listed && listed.sessions.find((session) => session.sessionId === reviewSessionId)).toMatchObject({ kind: 'review', nodeId: 'basi' });
    const read = await readHistory(database.pool, caller, { sessionId: reviewSessionId });
    expect('items' in read && read.items.filter((item) => item.kind === 'outcome')).toEqual([expect.objectContaining({ targetId: 'b1', result: 'Corretta' })]);
    // Review results are not in `search_history` (it searches messages): they are reached with `list_sessions` and `read_history`, as above.
    // The study chat's messages read back with the node they were written on.
    const study = await readHistory(database.pool, caller, { sessionId });
    expect('items' in study && study.items.filter((item) => item.kind === 'message').every((item) => item.nodeId === 'basi')).toBe(true);
  }, 900_000);
});

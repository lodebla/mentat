// T19 API: «Termina sessione» on the real path (web, worker, Postgres, controlled provider). Repeated and stale closures change nothing,
// the closure card lists the open question in words, the closure is no evidence, the return finds the same question once, and a
// session erasure takes the card along.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectEvent } from '../packages/contract/src/index';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };

const ROADMAP_MODEL = 't19-api-roadmap';
const TUTOR_MODEL = 't19-api-tutor';
const GENERATOR_MODEL = 't19-api-generator';
const SOLVER_MODEL = 't19-api-solver';
const REVIEWER_MODEL = 't19-api-reviewer';
const QUESTION = 'Che cosa succede a una lettura dalla replica mentre il primario scrive?';
const RETURN_QUESTION = 'Da dove vuoi ripartire?';
const performanceId = crypto.randomUUID();

const roadmap = {
  version: '1',
  concepts: [{ id: 'replication', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] }],
  targets: [{ id: 't19-api-target', conceptId: 'replication', revision: '1', statement: 'Spiegare il ritardo della replica', requiredLevel: 2 }],
  performances: [{ id: performanceId, description: 'Ragionare sul ritardo della replica', conceptIds: ['replication'] }],
};
const poolItem = {
  itemId: 't19-api-item', knowledgeTarget: 't19-api-target', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale effetto può avere una replica in ritardo?',
  options: [{ id: 'o1', text: 'Una lettura può restituire uno stato precedente', correct: true }, { id: 'o2', text: 'Una scrittura viene annullata', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
const tutorScript: { name: string; args: object }[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function lastUserPayload(input: ProviderInput): Record<string, unknown> {
  const content = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
  return JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as Record<string, unknown>;
}

const server: Server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    try {
      const input = JSON.parse(body) as ProviderInput;
      let name = input.tools[0]?.function.name;
      let args: object | undefined;
      if (input.model === ROADMAP_MODEL) {
        name = 'propose_roadmap';
        args = roadmap;
      } else if (input.model === TUTOR_MODEL) {
        const call = tutorScript.shift();
        if (!call) throw new Error('Unexpected Tutor invocation without a scripted tool call.');
        name = call.name;
        args = call.args;
      } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_draft') {
        const preparation = lastUserPayload(input);
        args = { item: { ...poolItem, itemId: preparation.itemId ?? poolItem.itemId, knowledgeTarget: preparation.targetId ?? poolItem.knowledgeTarget, targetRevision: preparation.targetRevision ?? poolItem.targetRevision } };
      } else if (input.model === SOLVER_MODEL && name === 'submit_solver_feedback') {
        args = { answer: 'Una lettura può restituire uno stato precedente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_decision') {
        args = { decision: 'keep', rationale: 'Coerente.', unresolvedSubstantialIssue: false, item: lastUserPayload(input).draft };
      }
      if (!name || !args) throw new Error(`Unexpected controlled-provider request for ${input.model}.`);
      const toolCall = { index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } };
      const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(chunk({ tool_calls: [toolCall] }, null));
      response.write(chunk({}, 'tool_calls'));
      response.end('data: [DONE]\n\n');
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: String(error) } }));
    }
  });
});

const endedEvents = (events: readonly ProjectEvent[]) => events.flatMap((event) => event.type === 'session_ended' ? [event] : []);

async function refusal(promise: Promise<unknown>): Promise<MentatApiError> {
  const error = await promise.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof MentatApiError)) throw new Error(`Expected a refused command, got ${String(error)}.`);
  return error;
}

describe('T19: «Termina sessione» through the public API', () => {
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't19-api@example.test', password: 'a-long-t19-api-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Missing provider endpoint credential.');
    for (const [role, model] of [['roadmap_generator', ROADMAP_MODEL], ['exercise_generator', GENERATOR_MODEL], ['solver', SOLVER_MODEL], ['reviewer', REVIEWER_MODEL], ['tutor', TUTOR_MODEL]] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  async function studySession(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const created = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Ritardo della replica', expectedCapabilities: 'Ragionare sulle letture' } });
    const projectId = created.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Ragionare sul ritardo della replica' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every(({ status }) => status !== 'pending');
    }, { timeout: 90_000 }).toBe(true);
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replication' })).refs.sessionId!;
    return { projectId, sessionId };
  }

  it('shows an outcome concluded after «Termina sessione» as «da vedere» on the ended session until it is resumed', async () => {
    const { projectId, sessionId } = await studySession('Esito dopo la chiusura');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'replication', knowledgeTarget: 't19-api-target', level: 1, intent: 'Verificare', presentation: { message: 'Una prova sul ritardo.' } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).exercises?.some(({ phase }) => phase === 'awaiting_answer') ?? false, { timeout: 60_000 }).toBe(true);
    const before = await client.getProject(projectId);
    const exerciseId = before.exercises!.find(({ phase }) => phase === 'awaiting_answer')!.exerciseId;

    // «Non lo so e termino»: the evaluation of the answer is queued by the closure and concludes after it.
    await client.endSession(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion, dontKnowExerciseId: exerciseId });
    const closure = endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)[0]!.data;
    // Answered «Non lo so» in this session: addressed, not learned here.
    expect(closure.targets).toEqual([expect.objectContaining({ targetId: 't19-api-target', learned: false })]);
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');

    const ended = await client.getProject(projectId);
    expect(ended.focus.activeSessionId).toBeNull();
    expect(ended.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'suspended', outcomesToSee: [exerciseId] });

    tutorScript.push({ name: 'ask', args: { conceptId: 'replication', intent: 'Riprendere', presentation: { message: RETURN_QUESTION }, response: { kind: 'free_text' } } });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: ended.focus.activationVersion, nodeId: 'replication', sessionId });
    expect((await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === sessionId)).not.toHaveProperty('outcomesToSee');
    // The resumed turn takes its scripted call before the next case scripts its own.
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some(({ text }) => text === RETURN_QUESTION) ?? false, { timeout: 60_000 }).toBe(true);
  }, 400_000);

  it('ends once, refuses repeated and stale closures, keeps the open question for the return and erases the card with the session', async () => {
    const { projectId, sessionId } = await studySession('Chiusura con una domanda aperta');

    tutorScript.push({ name: 'ask', args: { conceptId: 'replication', intent: 'Sondare', presentation: { message: QUESTION }, response: { kind: 'free_text' } } });
    await client.startTutor(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some(({ text }) => text === QUESTION) ?? false, { timeout: 60_000 }).toBe(true);
    const before = await client.getProject(projectId);
    const ask = before.conversation!.entries.find(({ text }) => text === QUESTION)!;

    // A closure built on an older activation is refused as stale and changes nothing.
    const stale = await refusal(client.endSession(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion - 1 }));
    expect(stale.status).toBe(409);
    expect(stale.code).toBe('stale');
    expect((await client.getProject(projectId)).focus.activeSessionId).toBe(sessionId);

    const command = { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion };
    const receipt = await client.endSession(projectId, command);
    expect(await client.endSession(projectId, command)).toEqual(receipt);
    expect(receipt.refs).toEqual({ projectId, sessionId });

    const ended = await client.getProject(projectId);
    expect(ended.focus.activeSessionId).toBeNull();
    expect(ended.focus.activationVersion).toBe(before.focus.activationVersion + 1);
    expect(ended.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'suspended', activities: [] });
    // The closure is neither evidence nor didactic completion: no exercise, no learning change.
    expect(ended.exercises ?? []).toEqual(before.exercises ?? []);
    expect(ended.learning ?? null).toEqual(before.learning ?? null);

    // A second closure of the same session, from another tab with the current version, is refused: there is nothing left to end.
    const repeated = await refusal(client.endSession(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: ended.focus.activationVersion }));
    expect(repeated.status).toBe(409);
    expect(repeated.details).toMatchObject({ conflictType: 'session_not_active', factId: sessionId });

    const events = endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ sessionId, causedBy: command.commandId, refs: { projectId, sessionId } });
    expect(events[0]!.data).toEqual({
      sessionId, nodeId: 'replication', activationVersion: ended.focus.activationVersion, endedAt: expect.any(String),
      targets: [], openQuestions: [{ entryId: ask.entryId, text: QUESTION }], nextReview: null,
    });

    // The return reopens the same conversation: the unanswered question is there once, still open, with its identity.
    tutorScript.push({ name: 'ask', args: { conceptId: 'replication', intent: 'Riprendere', presentation: { message: RETURN_QUESTION }, response: { kind: 'free_text' } } });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: ended.focus.activationVersion, nodeId: 'replication', sessionId });
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.some(({ text }) => text === RETURN_QUESTION) ?? false, { timeout: 60_000 }).toBe(true);
    const returned = await client.getProject(projectId);
    expect(returned.focus.activeSessionId).toBe(sessionId);
    expect(returned.conversation?.sessionId).toBe(sessionId);
    expect(returned.conversation?.entries.filter(({ text }) => text === QUESTION)).toEqual([{ ...ask, open: true }]);
    expect(endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(1);

    // Erasing the session takes its closure card along: no fact keeps the question or the card.
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(endedEvents(history.events)).toHaveLength(0);
    expect(JSON.stringify(history.events)).not.toContain(QUESTION);
  }, 400_000);
});

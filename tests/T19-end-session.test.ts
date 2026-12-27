// T19 API: «Termina sessione» on the real path (web, worker, Postgres, controlled provider). Repeated and stale closures change nothing,
// the closure card lists the open question in words, the closure is no evidence, the return finds the same question once, and a
// session erasure takes the card along. Also (the T19 acceptance): closing while an exercise evaluation is running and returning to the
// same session without duplicating its activity; refusing an implicit answer to an unanswered exercise unless the learner explicitly
// chooses «Non lo so». The closure is POST /api/projects/:id/commands/end_session; `session_ended` is the public, score-free closure
// summary; V04's GET /api/review-plan is the source of the optional next review (these fixtures create no due review).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type EndSessionCommand = { commandId: string; sessionId: string; expectedActivationVersion: number; dontKnowExerciseId?: string };
type ScriptedCall = { name: string; args: object };

const ROADMAP_MODEL = 't19-api-roadmap';
const TUTOR_MODEL = 't19-api-tutor';
const GENERATOR_MODEL = 't19-api-generator';
const SOLVER_MODEL = 't19-api-solver';
const REVIEWER_MODEL = 't19-api-reviewer';
const QUESTION = 'Che cosa succede a una lettura dalla replica mentre il primario scrive?';
const RETURN_QUESTION = 'Da dove vuoi ripartire?';
const TARGET_STATEMENT = 'Spiegare il ritardo della replica';
const QUEUED_MESSAGE = 'Nota da leggere dopo la valutazione: controllare la replica secondaria.';
const performanceId = crypto.randomUUID();

const roadmap = {
  version: '1',
  concepts: [{ id: 'replication', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] }],
  targets: [{ id: 't19-api-target', conceptId: 'replication', revision: '1', statement: TARGET_STATEMENT, requiredLevel: 2 }],
  performances: [{ id: performanceId, description: 'Ragionare sul ritardo della replica', conceptIds: ['replication'] }],
};
const poolItem = {
  itemId: 't19-api-item', knowledgeTarget: 't19-api-target', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale effetto può avere una replica in ritardo?',
  options: [{ id: 'o1', text: 'Una lettura può restituire uno stato precedente', correct: true }, { id: 'o2', text: 'Una scrittura viene annullata', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
// A level-2 trial is an open answer, the only kind the Reviewer evaluates (closed items are scored by the code): the evaluation the
// closure interrupts is the Reviewer's.
const openItem = {
  ...poolItem, memoryMeasurement: 'recall', level: 2, type: 'open_short', options: undefined,
  prompt: 'Che cosa può restituire una lettura da una replica in ritardo, e perché?',
  referenceAnswer: 'Uno stato precedente, perché la replica non ha ancora applicato le ultime scritture del primario.',
  evaluation: { criteria: [
    { id: 'c1', text: 'Dice che la lettura può restituire uno stato precedente', measurement: 'recall' },
    { id: 'c2', text: 'Collega l’effetto al ritardo della replica', measurement: 'recall' },
  ] },
  estimatedDurationSeconds: 60,
};
const OPEN_ANSWER = 'Può restituire uno stato precedente, perché la replica è in ritardo sul primario.';

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';
/**
 * Each test's project carries a tag in its goal, which every Tutor request repeats in its context: the scripted calls and the counted
 * invocations belong to the project of the request, so a late turn of another test's project consumes nothing.
 */
const tutorScripts = new Map<string, ScriptedCall[]>();
const tutorInvocations = new Map<string, number>();
/** Holds the Tutor turns of `gatedTag` while they run: a message the learner sends then is queued behind the exercise the turn administers. */
let tutorGate: Promise<void> | undefined;
let gatedTag = '';
let evaluationBarrier: Promise<void> | undefined;
let reviewerBlocked = false;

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
    void (async () => {
      try {
        const input = JSON.parse(body) as ProviderInput;
        let name = input.tools[0]?.function.name;
        let args: object | undefined;
        if (input.model === ROADMAP_MODEL) {
          name = 'propose_roadmap';
          args = roadmap;
        } else if (input.model === TUTOR_MODEL) {
          const tag = [...tutorScripts.keys()].find((key) => body.includes(key));
          if (tag === undefined) throw new Error('Tutor invocation for a project without a script.');
          tutorInvocations.set(tag, (tutorInvocations.get(tag) ?? 0) + 1);
          if (tutorGate && tag === gatedTag) await tutorGate;
          const call = tutorScripts.get(tag)!.shift();
          if (!call) throw new Error('Unexpected Tutor invocation without a scripted tool call.');
          name = call.name;
          args = call.args;
        } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_draft') {
          const preparation = lastUserPayload(input);
          // The draft answers the preparation it was asked for: its level and difficulty band.
          args = { item: {
            ...(preparation.level === 2 ? openItem : poolItem),
            difficultyBand: preparation.difficultyBand ?? poolItem.difficultyBand,
            itemId: preparation.itemId ?? poolItem.itemId,
            knowledgeTarget: preparation.targetId ?? poolItem.knowledgeTarget,
            targetRevision: preparation.targetRevision ?? poolItem.targetRevision,
          } };
        } else if (input.model === SOLVER_MODEL && name === 'submit_solver_feedback') {
          args = { answer: 'Una lettura può restituire uno stato precedente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_decision') {
          args = { decision: 'keep', rationale: 'Coerente.', unresolvedSubstantialIssue: false, item: lastUserPayload(input).draft };
        } else if (input.model === REVIEWER_MODEL && name === 'submit_verdict') {
          if (evaluationBarrier) {
            reviewerBlocked = true;
            await evaluationBarrier;
          }
          args = { criteria: [{ id: 'c1', met: true, quote: 'stato precedente' }, { id: 'c2', met: true, quote: 'in ritardo' }], misconceptions: [], flags: [] };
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
    })();
  });
});

const endedEvents = (events: readonly ProjectEvent[]) => events.flatMap((event) => event.type === 'session_ended' ? [event] : []);

async function endSession(projectId: string, input: EndSessionCommand): Promise<Response> {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/end_session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
}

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
    evaluationBarrier = undefined;
    await environment?.close();
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  let studies = 0;
  /** A study session on «replication»; `admitted`: every preparation of the pool has been admitted, not only settled. */
  async function studySession(topic: string, admitted = false): Promise<{ projectId: string; sessionId: string; tag: string; tutorScript: ScriptedCall[] }> {
    const tag = `[t19-project-${++studies}]`;
    const tutorScript: ScriptedCall[] = [];
    tutorScripts.set(tag, tutorScript);
    const created = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Ritardo della replica ${tag}`, expectedCapabilities: 'Ragionare sulle letture' } });
    const projectId = created.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Ragionare sul ritardo della replica' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every(({ status }) => (admitted ? status === 'admitted' : status !== 'pending'));
    }, { timeout: 90_000 }).toBe(true);
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'replication' })).refs.sessionId!;
    return { projectId, sessionId, tag, tutorScript };
  }

  it('shows an outcome concluded after «Termina sessione» as «da vedere» on the ended session until it is resumed', async () => {
    const { projectId, sessionId, tutorScript } = await studySession('Esito dopo la chiusura');
    tutorScript.push({ name: 'exercise', args: { conceptId: 'replication', knowledgeTarget: 't19-api-target', intent: 'Verificare', presentation: { message: 'Una prova sul ritardo.' } } });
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

    tutorScript.push(
      { name: 'ask', args: { conceptId: 'replication', intent: 'Riprendere', presentation: { message: RETURN_QUESTION }, response: { kind: 'free_text' } } },
      { name: 'explain', args: { conceptId: 'replication', intent: 'Dare un primo passo', presentation: {
        message: 'Parti dal ritardo della replica. Confronta il momento della lettura con quello in cui arriva la scrittura.',
      } } },
    );
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: ended.focus.activationVersion, nodeId: 'replication', sessionId });
    expect((await client.getProject(projectId)).focus.sessions.find((session) => session.sessionId === sessionId)).not.toHaveProperty('outcomesToSee');
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries
      .filter((entry) => entry.author === 'tutor' && !entry.interrupted)
      .map((entry) => entry.action), { timeout: 60_000 }).toEqual(['exercise', 'explain']);
  }, 400_000);

  it('ends once, refuses repeated and stale closures, keeps the open question for the return and erases the card with the session', async () => {
    const { projectId, sessionId, tutorScript } = await studySession('Chiusura con una domanda aperta');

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

  it('closes once during evaluation, then returns to the same session and activity', async () => {
    const { projectId, sessionId, tag, tutorScript } = await studySession('Chiusura durante la valutazione', true);
    // A level-1 pass already recorded: the code asks the Tutor's exercise at level 2, the open answer the Reviewer evaluates.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't19-api-target' });
    tutorScript.push({
      name: 'exercise',
      args: {
        conceptId: 'replication',
        knowledgeTarget: 't19-api-target',
        intent: 'Verificare la comprensione',
        presentation: { message: 'Una prova sul ritardo della replica.' },
      },
    });
    // The server refuses help while a trial is open (T09): the message is queued while the Tutor's turn is introducing the
    // exercise, and then waits behind it.
    const tutorTurn = Promise.withResolvers<void>();
    tutorGate = tutorTurn.promise;
    gatedTag = tag;
    try {
      await client.startTutor(projectId, {
        commandId: newCommandId(),
        sessionId,
        expectedActivationVersion: 1,
      });
      await expect.poll(() => tutorInvocations.get(tag) ?? 0, { timeout: 60_000 }).toBe(1);
      await client.sendTutorMessage(projectId, {
        commandId: newCommandId(),
        sessionId,
        expectedActivationVersion: 1,
        text: QUEUED_MESSAGE,
      });
    } finally {
      tutorGate = undefined;
      tutorTurn.resolve();
    }
    await expect.poll(async () =>
      (await client.getProject(projectId)).exercises?.some(({ phase }) => phase === 'awaiting_answer') ?? false,
    { timeout: 60_000 }).toBe(true);

    const administered = await client.getProject(projectId);
    const exercise = administered.exercises?.find(({ phase }) => phase === 'awaiting_answer');
    expect(exercise).toBeDefined();
    if (!exercise) throw new Error('The Tutor did not administer the scripted exercise.');

    const queuedSnapshot: ProjectSnapshot = await client.getProject(projectId);
    const queuedEntry = queuedSnapshot.conversation?.entries.find(({ text }) => text === QUEUED_MESSAGE);
    expect(queuedEntry).toMatchObject({
      author: 'learner',
      sessionId,
      delivery: 'queued',
      deliveryNote: 'arriverà dopo l’esercizio',
    });
    if (!queuedEntry) throw new Error('The learner message was not retained in the exercise queue.');

    // The Reviewer may be called as soon as the answer is in: it is held from then on, so the evaluation is still running at the closure.
    const evaluation = Promise.withResolvers<void>();
    evaluationBarrier = evaluation.promise;
    reviewerBlocked = false;
    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(),
      exerciseId: exercise.exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: OPEN_ANSWER } },
    });
    await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');

    try {
      await client.closeExerciseDifficulty(projectId, {
        commandId: newCommandId(),
        exerciseId: exercise.exerciseId,
        choice: 'easy',
      });
      await expect.poll(() => reviewerBlocked, { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluating');

      const beforeClosure: ProjectSnapshot = await client.getProject(projectId);
      const command: EndSessionCommand = {
        commandId: newCommandId(),
        sessionId,
        expectedActivationVersion: beforeClosure.focus.activationVersion,
      };
      const firstResponse = await endSession(projectId, command);
      expect(firstResponse.status).toBe(200);
      const receipt = await firstResponse.clone().json();

      const replay = await endSession(projectId, command);
      expect(replay.status).toBe(firstResponse.status);
      expect(await replay.json()).toEqual(receipt);

      const closed: ProjectSnapshot = await client.getProject(projectId);
      expect(closed.focus.activeSessionId).toBeNull();
      expect(closed.learning ?? null).toEqual(beforeClosure.learning ?? null);
      expect(await client.getExercise(projectId, exercise.exerciseId)).toMatchObject({ phase: 'evaluating' });

      const history = await client.getProjectEventHistory(projectId, undefined, 100);
      const endEvents = endedEvents(history.events);
      expect(endEvents).toHaveLength(1);
      const endEvent = endEvents[0];
      if (!endEvent) throw new Error('The explicit session-ended fact was not recorded.');
      const closureRecord = JSON.stringify({ receipt, event: endEvent });
      expect(closureRecord).toContain(TARGET_STATEMENT);
      expect(closureRecord).not.toMatch(/"(?:score|scores|points|percentage|grade)"\s*:/i);

      evaluation.resolve();
      evaluationBarrier = undefined;
      await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
      const evaluated = await client.getExercise(projectId, exercise.exerciseId);
      expect(evaluated).toMatchObject({ exerciseId: exercise.exerciseId, phase: 'evaluated', answer: { kind: 'answer' } });
      if (evaluated.phase !== 'evaluated') throw new Error('The evaluation did not conclude.');
      expect(evaluated.evaluationRunId).toEqual(expect.any(String));

      tutorScript.push({
        name: 'ask',
        args: {
          conceptId: 'replication',
          intent: 'Continuare la conversazione',
          presentation: { message: 'Che cosa vuoi approfondire sul ritardo?' },
          response: { kind: 'free_text' },
        },
      });
      await client.activateSession(projectId, {
        commandId: newCommandId(),
        expectedActivationVersion: closed.focus.activationVersion,
        nodeId: 'replication',
        sessionId,
      });
      await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId, { timeout: 60_000 }).toBe(sessionId);

      const returned: ProjectSnapshot = await client.getProject(projectId);
      expect(returned.conversation?.sessionId).toBe(sessionId);
      const retainedMessage = returned.conversation?.entries.filter(({ text }) => text === QUEUED_MESSAGE) ?? [];
      expect(retainedMessage).toHaveLength(1);
      expect(retainedMessage[0]).toMatchObject({ entryId: queuedEntry.entryId, sessionId, text: QUEUED_MESSAGE });

      const returnedSession = returned.focus.sessions.find(({ sessionId: id }) => id === sessionId);
      const retainedActivities = returnedSession?.activities.filter(({ exerciseId: id }) => id === exercise.exerciseId) ?? [];
      expect(retainedActivities).toHaveLength(1);
      expect(retainedActivities[0]).toMatchObject({
        exerciseId: exercise.exerciseId,
        phase: 'evaluated',
        evaluationRunId: evaluated.evaluationRunId,
      });
      expect(endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(1);
    } finally {
      evaluation.resolve();
      evaluationBarrier = undefined;
    }
  }, 400_000);

  it('does not answer an open exercise unless the learner explicitly chooses «Non lo so» and terminate', async () => {
    const { projectId, sessionId, tutorScript } = await studySession('Scelta esplicita su una prova aperta', true);
    tutorScript.push({
      name: 'exercise',
      args: {
        conceptId: 'replication',
        knowledgeTarget: 't19-api-target',
        intent: 'Verificare la comprensione',
        presentation: { message: 'Una prova ancora senza risposta.' },
      },
    });
    await client.startTutor(projectId, {
      commandId: newCommandId(),
      sessionId,
      expectedActivationVersion: 1,
    });
    await expect.poll(async () =>
      (await client.getProject(projectId)).exercises?.some(({ phase }) => phase === 'awaiting_answer') ?? false,
    { timeout: 60_000 }).toBe(true);

    const before: ProjectSnapshot = await client.getProject(projectId);
    const exercise = before.exercises?.find(({ phase }) => phase === 'awaiting_answer');
    expect(exercise).toBeDefined();
    if (!exercise) throw new Error('The unanswered exercise was not administered.');

    const refused = await endSession(projectId, {
      commandId: newCommandId(),
      sessionId,
      expectedActivationVersion: before.focus.activationVersion,
    });
    expect(refused.status).toBe(409);
    expect(await client.getExercise(projectId, exercise.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });

    const unchanged: ProjectSnapshot = await client.getProject(projectId);
    expect(unchanged.focus.activeSessionId).toBe(sessionId);
    expect(unchanged.learning ?? null).toEqual(before.learning ?? null);
    expect(endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(0);

    const explicit = await endSession(projectId, {
      commandId: newCommandId(),
      sessionId,
      expectedActivationVersion: before.focus.activationVersion,
      dontKnowExerciseId: exercise.exerciseId,
    });
    expect(explicit.status).toBe(200);

    const recorded = await client.getExercise(projectId, exercise.exerciseId);
    expect(recorded).toMatchObject({ exerciseId: exercise.exerciseId, answer: { kind: 'dont_know' } });
    expect(JSON.stringify(recorded)).not.toContain('perceivedDifficulty');

    const ended: ProjectSnapshot = await client.getProject(projectId);
    expect(ended.focus.activeSessionId).toBeNull();
    const session = ended.focus.sessions.find(({ sessionId: id }) => id === sessionId);
    expect(session?.activities.filter(({ exerciseId: id }) => id === exercise.exerciseId)).toHaveLength(1);
    expect(endedEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(1);
  }, 400_000);
});

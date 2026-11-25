// Acceptance tests written by the orchestrator BEFORE the implementation of T19.
// Public API only (commands, project snapshot and event history); the controlled provider is the model boundary.
// The implementer may adapt them without weakening the behaviour asserted here, documenting changes in the
// ticket's acceptance-test change log.
//
// Scenarios chosen: closing while an exercise evaluation is running and returning to the same session without
// duplicating its activity; and refusing an implicit answer to an unanswered exercise unless the learner explicitly
// chooses «Non lo so».
// Assumptions to adapt (and log):
// - explicit closure is POST /api/projects/:id/commands/end_session with { commandId, sessionId,
//   expectedActivationVersion, dontKnowExerciseId? }; replaying the same command is idempotent;
// - closing with an unanswered exercise and no `dontKnowExerciseId` returns 409 without changing state;
//   supplying that ID records only the explicit `dont_know` answer and ends the session without a difficulty choice;
// - `session_ended` is a public event containing the score-free closure summary, including the addressed target;
// - `activateSession` with the ended session ID reopens that same session and retains its activity and conversation;
// - V04's GET /api/review-plan is the source for the optional next review. These fixtures do not create a due review.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedCall = { name: string; args: object };
type ProviderInput = {
  model: string;
  tools: { function: { name: string } }[];
  messages: { role: string; content: string | { text?: string }[] }[];
};
type EndSessionCommand = {
  commandId: string;
  sessionId: string;
  expectedActivationVersion: number;
  dontKnowExerciseId?: string;
};

const ROADMAP_MODEL = 't19-roadmap-model';
const TUTOR_MODEL = 't19-tutor-model';
const GENERATOR_MODEL = 't19-generator-model';
const SOLVER_MODEL = 't19-solver-model';
const REVIEWER_MODEL = 't19-reviewer-model';
const TARGET_STATEMENT = 'Spiegare come il ritardo influenza le letture dalla replica';
const QUEUED_MESSAGE = 'Nota da leggere dopo la valutazione: controllare la replica secondaria.';
const performanceId = crypto.randomUUID();

const roadmap = {
  version: '1',
  concepts: [{ id: 'replication', title: 'Replica', estimatedMinutes: 25, prerequisiteIds: [] }],
  targets: [{ id: 't19-target', conceptId: 'replication', revision: '1', statement: TARGET_STATEMENT, requiredLevel: 2 }],
  performances: [{ id: performanceId, description: 'Ragionare sul ritardo della replica', conceptIds: ['replication'] }],
};

const poolItem = {
  itemId: 't19-item',
  knowledgeTarget: 't19-target',
  targetRevision: '1',
  memoryMeasurement: 'none',
  difficultyBand: 'intermediate',
  level: 1,
  type: 'multiple_choice',
  prompt: 'Quale effetto può avere una replica in ritardo?',
  options: [
    { id: 'o1', text: 'Una lettura può restituire uno stato precedente', correct: true },
    { id: 'o2', text: 'Una scrittura viene sempre annullata', correct: false },
  ],
  estimatedDurationSeconds: 45,
  version: 1,
  status: 'draft',
};

// A level-2 trial is an open answer, the only kind the Reviewer evaluates (closed items are scored by the code): the evaluation the
// first case interrupts the session during is the Reviewer's.
const openItem = {
  ...poolItem,
  memoryMeasurement: 'recall',
  level: 2,
  type: 'open_short',
  options: undefined,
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
const tutorScript: ScriptedCall[] = [];
let evaluationBarrier: Promise<void> | undefined;
let releaseEvaluation: (() => void) | undefined;
let reviewerBlocked = false;
/** Holds a Tutor turn while it runs: a message the learner sends then is queued behind the exercise the turn administers. */
let tutorGate: Promise<void> | undefined;
let tutorInvocations = 0;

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
  const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
  return JSON.parse(text) as Record<string, unknown>;
}

function endedSessionEvents(events: readonly ProjectEvent[]): ProjectEvent[] {
  return events.filter((event) => String(event.type) === 'session_ended');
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
          tutorInvocations += 1;
          if (tutorGate) await tutorGate;
          const call = tutorScript.shift();
          if (!call) throw new Error('Unexpected Tutor invocation without a scripted tool call.');
          name = call.name;
          args = call.args;
        } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_draft') {
          const preparation = lastUserPayload(input);
          // The draft answers the preparation it was asked for: its level and difficulty band.
          args = {
            item: {
              ...(preparation.level === 2 ? openItem : poolItem),
              difficultyBand: preparation.difficultyBand ?? poolItem.difficultyBand,
              itemId: preparation.itemId ?? poolItem.itemId,
              knowledgeTarget: preparation.targetId ?? poolItem.knowledgeTarget,
              targetRevision: preparation.targetRevision ?? poolItem.targetRevision,
            },
          };
        } else if (input.model === GENERATOR_MODEL && name === 'submit_exercise_decision') {
          // The generator decides on its own draft after the solver's feedback.
          args = { decision: 'keep', rationale: 'La risposta di riferimento è coerente.', unresolvedSubstantialIssue: false, item: lastUserPayload(input).draft };
        } else if (input.model === SOLVER_MODEL && name === 'submit_solver_feedback') {
          args = { answer: 'Una lettura può restituire uno stato precedente.', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        } else if (input.model === REVIEWER_MODEL && name === 'submit_verdict') {
          if (evaluationBarrier) {
            reviewerBlocked = true;
            await evaluationBarrier;
          }
          args = {
            criteria: [{ id: 'c1', met: true, quote: 'stato precedente' }, { id: 'c2', met: true, quote: 'in ritardo' }],
            misconceptions: [],
            flags: [],
          };
        }

        if (!name || !args) throw new Error(`Unexpected controlled-provider request for ${input.model}.`);

        const toolCall = {
          index: 0,
          id: 'call-1',
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        };
        const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({
          id: 'controlled',
          object: 'chat.completion.chunk',
          created: 1,
          model: input.model,
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;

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

async function endSession(projectId: string, input: EndSessionCommand): Promise<Response> {
  return authenticatedFetch(`${environment.baseUrl}/api/projects/${encodeURIComponent(projectId)}/commands/end_session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

describe('T19 acceptance: explicit session closure preserves the learner’s choices and unfinished work', () => {
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('The controlled provider did not bind.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 't19@example.test',
      password: 'a-long-t19-password',
      birthYear: 1990,
    });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `http://127.0.0.1:${address.port}/v1\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Missing provider endpoint credential.');

    for (const [role, model] of [
      ['roadmap_generator', ROADMAP_MODEL],
      ['exercise_generator', GENERATOR_MODEL],
      ['solver', SOLVER_MODEL],
      ['reviewer', REVIEWER_MODEL],
      ['tutor', TUTOR_MODEL],
    ] as const) {
      await client.configureModel({
        role,
        provider: 'openai-compatible',
        api: 'openai-completions',
        accessMode: 'local',
        model,
        endpointCredentialId,
        apiKeyCredentialId: null,
        parameters: {},
      });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterAll(async () => {
    releaseEvaluation?.();
    evaluationBarrier = undefined;
    await environment?.close();
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  async function study(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const created = await client.createProject({
      commandId: newCommandId(),
      topic,
      goal: { expectedKnowledge: 'Ritardo della replica', expectedCapabilities: 'Ragionare su letture non aggiornate' },
    });
    const projectId = created.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');

    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Ragionare sul ritardo della replica' }],
    });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });

    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every(({ status }) => status === 'admitted');
    }, { timeout: 90_000 }).toBe(true);

    const activation = await client.activateSession(projectId, {
      commandId: newCommandId(),
      expectedActivationVersion: 0,
      nodeId: 'replication',
    });
    return { projectId, sessionId: activation.refs.sessionId! };
  }

  it('closes once during evaluation, then returns to the same session and activity', async () => {
    tutorScript.length = 0;
    const { projectId, sessionId } = await study('Chiusura durante la valutazione');
    tutorScript.push({
      name: 'exercise',
      args: {
        conceptId: 'replication',
        knowledgeTarget: 't19-target',
        level: 2,
        intent: 'Verificare la comprensione',
        presentation: { message: 'Una prova sul ritardo della replica.' },
      },
    });
    // The server refuses help while a trial is open (T09): the message is queued while the Tutor's turn is introducing the
    // exercise, and then waits behind it.
    const invocationsBefore = tutorInvocations;
    const tutorTurn = Promise.withResolvers<void>();
    tutorGate = tutorTurn.promise;
    try {
      await client.startTutor(projectId, {
        commandId: newCommandId(),
        sessionId,
        expectedActivationVersion: 1,
      });
      await expect.poll(() => tutorInvocations - invocationsBefore, { timeout: 30_000 }).toBe(1);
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
    releaseEvaluation = evaluation.resolve;
    reviewerBlocked = false;
    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(),
      exerciseId: exercise.exerciseId,
      answer: { kind: 'answer', response: { type: 'open_short', text: OPEN_ANSWER } },
    });
    await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 30_000 }).toBe('difficulty_pending');

    try {
      await client.closeExerciseDifficulty(projectId, {
        commandId: newCommandId(),
        exerciseId: exercise.exerciseId,
        choice: 'easy',
      });
      await expect.poll(() => reviewerBlocked, { timeout: 60_000 }).toBe(true);
      await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 30_000 }).toBe('evaluating');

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
      const endEvents = endedSessionEvents(history.events);
      expect(endEvents).toHaveLength(1);
      const endEvent = endEvents[0];
      if (!endEvent) throw new Error('The explicit session-ended fact was not recorded.');
      const closureRecord = JSON.stringify({ receipt, event: endEvent });
      expect(closureRecord).toContain(TARGET_STATEMENT);
      expect(closureRecord).not.toMatch(/"(?:score|scores|points|percentage|grade)"\s*:/i);

      evaluation.resolve();
      releaseEvaluation = undefined;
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
      await expect.poll(async () => (await client.getProject(projectId)).focus.activeSessionId, { timeout: 30_000 }).toBe(sessionId);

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
      expect(endedSessionEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(1);
    } finally {
      evaluation.resolve();
      releaseEvaluation = undefined;
      evaluationBarrier = undefined;
    }
  }, 400_000);

  it('does not answer an open exercise unless the learner explicitly chooses «Non lo so» and terminate', async () => {
    tutorScript.length = 0;
    const { projectId, sessionId } = await study('Scelta esplicita su una prova aperta');
    tutorScript.push({
      name: 'exercise',
      args: {
        conceptId: 'replication',
        knowledgeTarget: 't19-target',
        level: 1,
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
    expect(endedSessionEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(0);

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
    expect(endedSessionEvents((await client.getProjectEventHistory(projectId, undefined, 100)).events)).toHaveLength(1);
  }, 400_000);
});

// Acceptance test written by the orchestrator BEFORE the implementation of R13.
// Public API only (SDK, project snapshot and event history) with a controlled local provider.
// The implementer may adapt the test, but must not weaken its behaviour; document any changes.
//
// Scenarios selected: «Studia questo nodo» on an available node, then «Prosegui comunque»
// on a node whose prerequisite remains untouched, followed by resuming the original session.
// «Parti da qui» and «Prossimo nodo» are intentionally outside this test.
//
// Assumptions to adapt (and log):
// - both selected Roadmap actions use the shared SDK `activateSession` command;
// - selecting an available node omits `access`; «Prosegui comunque» sends
//   `access: 'learner_request'`; resuming a suspended node passes its existing `sessionId`;
// - a completed exercise remains in `focus.sessions[].activities`, including while its session
//   is suspended, and `session_switched` history facts contain the committed focus snapshot.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ActivateSessionRequest, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = {
  model: string;
  tools: { function: { name: string } }[];
  messages: { role: string; content: string | { text?: string }[] }[];
};

type ExercisePreparationInput = {
  itemId?: string;
  targetId?: string;
  targetRevision?: string;
  level?: number;
  draft?: object;
};

const ROADMAP_MODEL = 'r13-roadmap-model';
const EXERCISE_MODEL = 'r13-exercise-model';
const SOLVER_MODEL = 'r13-solver-model';
const performanceId = crypto.randomUUID();

let environment: TestEnvironment;
let client: MentatClient;
let cookie = '';

const roadmap = {
  version: '1',
  concepts: [
    { id: 'node-a', title: 'Join di base', estimatedMinutes: 20, prerequisiteIds: [] },
    { id: 'node-prerequisite', title: 'Prerequisiti SQL', estimatedMinutes: 25, prerequisiteIds: [] },
    { id: 'node-b', title: 'Join avanzate', estimatedMinutes: 30, prerequisiteIds: ['node-prerequisite'] },
  ],
  targets: [
    { id: 'target-a', conceptId: 'node-a', revision: '1', statement: 'Spiegare una join di base', requiredLevel: 2 },
    { id: 'target-prerequisite', conceptId: 'node-prerequisite', revision: '1', statement: 'Spiegare i prerequisiti SQL', requiredLevel: 2 },
    { id: 'target-b', conceptId: 'node-b', revision: '1', statement: 'Spiegare una join avanzata', requiredLevel: 2 },
  ],
  performances: [{
    id: performanceId,
    description: 'Scrivere query SQL',
    conceptIds: ['node-a', 'node-prerequisite', 'node-b'],
  }],
};

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function contentText(content: string | { text?: string }[]): string {
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

function availabilityFor(snapshot: ProjectSnapshot, conceptId: string): ProjectSnapshot['focus']['availability'][number] {
  const availability = snapshot.focus.availability.find((entry) => entry.conceptId === conceptId);
  if (!availability) throw new Error(`Availability for ${conceptId} is missing.`);
  return availability;
}

function itemFor(preparation: ExercisePreparationInput) {
  const targetId = preparation.targetId ?? 'target-a';
  const targetRevision = preparation.targetRevision ?? '1';
  const level = preparation.level === 2 || preparation.level === 3 ? preparation.level : 1;
  const common = {
    itemId: preparation.itemId ?? `r13-${targetId}-${level}`,
    knowledgeTarget: targetId,
    targetRevision,
    difficultyBand: 'intermediate',
    level,
    estimatedDurationSeconds: 45,
    version: 1,
    status: 'draft',
  };

  if (level === 3) {
    return {
      ...common,
      memoryMeasurement: 'none',
      type: 'open_short',
      prompt: 'Spiega quale join mantiene le righe senza corrispondenza.',
      referenceAnswer: 'Una LEFT JOIN mantiene tutte le righe della tabella sinistra.',
      evaluation: {
        criteria: [
          { id: 'c1', text: 'Identifica la LEFT JOIN.' },
          { id: 'c2', text: 'Spiega quali righe vengono mantenute.' },
        ],
      },
    };
  }

  if (level === 2) {
    return {
      ...common,
      memoryMeasurement: 'recall',
      type: 'completion',
      prompt: 'Quale join mantiene le righe senza corrispondenza a sinistra?',
      ordered: true,
      spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
    };
  }

  return {
    ...common,
    memoryMeasurement: 'none',
    type: 'multiple_choice',
    prompt: 'Quale join mantiene le righe senza corrispondenza a sinistra?',
    options: [
      { id: 'left', text: 'LEFT JOIN', correct: true },
      { id: 'inner', text: 'INNER JOIN', correct: false },
    ],
  };
}

const provider: Server = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const offeredTools = input.tools.map((tool) => tool.function.name);
    let name: string | undefined;
    let args: unknown;

    if (input.model === ROADMAP_MODEL) {
      name = 'propose_roadmap';
      args = roadmap;
    } else {
      name = [
        'submit_exercise_draft',
        'submit_solver_feedback',
        'submit_exercise_decision',
      ].find((toolName) => offeredTools.includes(toolName));

      if (!name) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: { message: `Unexpected provider request for ${input.model}.` } }));
        return;
      }

      if (name === 'submit_solver_feedback') {
        args = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      } else {
        const userMessage = input.messages.findLast((message) => message.role === 'user');
        if (!userMessage) {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Exercise preparation request has no user message.' } }));
          return;
        }
        const preparation = JSON.parse(contentText(userMessage.content)) as ExercisePreparationInput;
        args = name === 'submit_exercise_draft'
          ? { item: itemFor(preparation) }
          : {
              decision: 'keep',
              rationale: 'Il risolutore concorda.',
              unresolvedSubstantialIssue: false,
              item: preparation.draft,
            };
      }
    }

    const chunk = (delta: object, finishReason: string | null) =>
      `data: ${JSON.stringify({
        id: 'controlled',
        object: 'chat.completion.chunk',
        created: 1,
        model: input.model,
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`;

    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({
      tool_calls: [{
        index: 0,
        id: 'call-1',
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      }],
    }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

describe('R13 acceptance: cambiare nodo mantiene sessioni e attività', () => {
  beforeAll(async () => {
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'r13@example.test',
      password: 'a-long-r13-password',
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
    const endpointCredentialId = credentials.find((entry) => entry.kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Provider endpoint credential is missing.');

    for (const [role, model] of [
      ['roadmap_generator', ROADMAP_MODEL],
      ['exercise_generator', EXERCISE_MODEL],
      ['solver', SOLVER_MODEL],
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
    await environment?.close();
    if (provider.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('conserva l’attività sul nodo sospeso dopo «Prosegui comunque» e riattiva la stessa sessione', async () => {
    const project = await client.createProject({
      commandId: newCommandId(),
      topic: 'Join SQL',
      goal: { expectedKnowledge: 'Join SQL', expectedCapabilities: 'Scrivere query SQL' },
    });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Scrivere query SQL' }],
    });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 30_000 }).toBe('approved');

    const preparation = await client.prepareExercise(projectId, {
      commandId: newCommandId(),
      targetId: 'target-a',
      level: 1,
    });
    const workId = preparation.workId;
    if (!workId) throw new Error('Exercise preparation did not return a workId.');
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status;
    }, { timeout: 90_000 }).toBe('admitted');

    const beforeStudy = await client.getProject(projectId);
    expect(availabilityFor(beforeStudy, 'node-a').availability).toBe('available');
    const studyCommand: ActivateSessionRequest = {
      commandId: newCommandId(),
      expectedActivationVersion: beforeStudy.focus.activationVersion,
      nodeId: 'node-a',
    };
    const started = await client.activateSession(projectId, studyCommand);
    const firstSessionId = started.refs.sessionId;
    if (!firstSessionId) throw new Error('Studying node-a did not return a sessionId.');

    const administration = await client.administerExercise(projectId, {
      commandId: newCommandId(),
      targetId: 'target-a',
      level: 1,
    });
    const exerciseId = administration.refs.exerciseId;
    if (!exerciseId) throw new Error('Exercise administration did not return an exerciseId.');
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.focus.sessions
        .find((session) => session.sessionId === firstSessionId)
        ?.activities.some((activity) => activity.exerciseId === exerciseId) ?? false;
    }, { timeout: 30_000 }).toBe(true);

    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(),
      exerciseId,
      answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['inner'] } },
    });
    await client.closeExerciseDifficulty(projectId, {
      commandId: newCommandId(),
      exerciseId,
      choice: 'effortful',
    });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');

    const beforeSwitch = await client.getProject(projectId);
    const lockedNode = availabilityFor(beforeSwitch, 'node-b');
    expect(lockedNode.availability).toBe('locked');
    expect(lockedNode.learnedTargetCount).toBe(0);
    expect(availabilityFor(beforeSwitch, 'node-prerequisite').learnedTargetCount).toBe(0);
    expect(beforeSwitch.focus.sessions.find((session) => session.sessionId === firstSessionId)?.activities)
      .toEqual(expect.arrayContaining([expect.objectContaining({ exerciseId, phase: 'evaluated' })]));

    const manualCommand: ActivateSessionRequest = {
      commandId: newCommandId(),
      expectedActivationVersion: beforeSwitch.focus.activationVersion,
      nodeId: 'node-b',
      access: 'learner_request',
    };
    const switched = await client.activateSession(projectId, manualCommand);
    const secondSessionId = switched.refs.sessionId;
    if (!secondSessionId) throw new Error('«Prosegui comunque» did not return a sessionId.');
    expect(switched.refs.previousSessionId).toBe(firstSessionId);

    const afterSwitch = await client.getProject(projectId);
    expect(afterSwitch.focus).toMatchObject({
      activationVersion: beforeSwitch.focus.activationVersion + 1,
      activeSessionId: secondSessionId,
    });
    expect(afterSwitch.focus.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: firstSessionId,
        nodeId: 'node-a',
        status: 'suspended',
        activities: expect.arrayContaining([expect.objectContaining({ exerciseId, phase: 'evaluated' })]),
      }),
      expect.objectContaining({ sessionId: secondSessionId, nodeId: 'node-b', status: 'active' }),
    ]));
    // R13: an outcome concluded before the switch is not an outcome «to see» on the suspended node.
    expect(afterSwitch.focus.sessions.find((session) => session.sessionId === firstSessionId)).not.toHaveProperty('outcomesToSee');
    expect(availabilityFor(afterSwitch, 'node-b')).toMatchObject({ progress: 'unseen', learnedTargetCount: 0 });
    expect(availabilityFor(afterSwitch, 'node-prerequisite')).toMatchObject({ progress: 'unseen', learnedTargetCount: 0 });
    expect(afterSwitch.focus.access.find((entry) => entry.conceptId === 'node-b')).toMatchObject({
      conceptId: 'node-b',
      mode: 'relaxed',
      reasons: expect.arrayContaining([
        expect.objectContaining({
          prerequisiteId: 'node-prerequisite',
          reason: 'learner_request',
          targetCount: 1,
          attemptedTargetCount: 0,
          learnedTargetCount: 0,
        }),
      ]),
    });

    const resumeCommand: ActivateSessionRequest = {
      commandId: newCommandId(),
      expectedActivationVersion: afterSwitch.focus.activationVersion,
      nodeId: 'node-a',
      sessionId: firstSessionId,
    };
    const resumed = await client.activateSession(projectId, resumeCommand);
    expect(resumed.refs.sessionId).toBe(firstSessionId);
    expect(resumed.refs.previousSessionId).toBe(secondSessionId);

    const afterResume = await client.getProject(projectId);
    expect(afterResume.focus).toMatchObject({
      activationVersion: afterSwitch.focus.activationVersion + 1,
      activeSessionId: firstSessionId,
    });
    expect(afterResume.focus.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        sessionId: firstSessionId,
        nodeId: 'node-a',
        status: 'active',
        activities: expect.arrayContaining([expect.objectContaining({ exerciseId, phase: 'evaluated' })]),
      }),
      expect.objectContaining({ sessionId: secondSessionId, nodeId: 'node-b', status: 'suspended' }),
    ]));
    expect(availabilityFor(afterResume, 'node-b')).toEqual(availabilityFor(afterSwitch, 'node-b'));

    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const switches = history.events.filter((event) => event.type === 'session_switched');
    expect(switches).toHaveLength(3);

    const manualEvent = switches.find((event) => event.causedBy === manualCommand.commandId);
    if (!manualEvent || manualEvent.type !== 'session_switched') throw new Error('Manual switch fact is missing.');
    expect(manualEvent.refs).toMatchObject({ sessionId: secondSessionId, previousSessionId: firstSessionId });
    expect(manualEvent.data.activeSessionId).toBe(secondSessionId);
    expect(manualEvent.data.sessions.find((session) => session.sessionId === firstSessionId))
      .toMatchObject({ status: 'suspended', activities: expect.arrayContaining([expect.objectContaining({ exerciseId, phase: 'evaluated' })]) });

    const resumeEvent = switches.find((event) => event.causedBy === resumeCommand.commandId);
    if (!resumeEvent || resumeEvent.type !== 'session_switched') throw new Error('Resume fact is missing.');
    expect(resumeEvent.refs).toMatchObject({ sessionId: firstSessionId, previousSessionId: secondSessionId });
    expect(resumeEvent.data.activeSessionId).toBe(firstSessionId);
    expect(resumeEvent.data.sessions.find((session) => session.sessionId === firstSessionId))
      .toMatchObject({ status: 'active', activities: expect.arrayContaining([expect.objectContaining({ exerciseId, phase: 'evaluated' })]) });
  }, 400_000);

  it('segna sul nodo sospeso l’esito concluso altrove senza spostare il focus, e lo mostra come arrivato altrove alla ripresa', async () => {
    const project = await client.createProject({
      commandId: newCommandId(),
      topic: 'Join SQL altrove',
      goal: { expectedKnowledge: 'Join SQL', expectedCapabilities: 'Scrivere query SQL' },
    });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Scrivere query SQL' }],
    });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const { workId } = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 'target-a', level: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).exercisePreparations?.find((entry) => entry.workId === workId)?.status, { timeout: 90_000 }).toBe('admitted');

    const started = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'node-a' });
    const firstSessionId = started.refs.sessionId!;
    const administration = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'target-a', level: 1 });
    const exerciseId = administration.refs.exerciseId!;

    // «Non lo so» is recorded by the switch itself: its evaluation can only conclude after node-a is suspended.
    const switched = await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: 1, nodeId: 'node-b', access: 'learner_request', dontKnowExerciseId: exerciseId,
    });
    const secondSessionId = switched.refs.sessionId!;
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 90_000 }).toBe('evaluated');

    const afterOutcome = await client.getProject(projectId);
    expect(afterOutcome.focus).toMatchObject({ activationVersion: 2, activeSessionId: secondSessionId });
    expect(afterOutcome.focus.sessions.find((session) => session.sessionId === firstSessionId)).toMatchObject({
      status: 'suspended',
      outcomesToSee: [exerciseId],
      activities: [expect.objectContaining({ exerciseId, phase: 'evaluated' })],
    });
    expect(afterOutcome.focus.sessions.find((session) => session.sessionId === secondSessionId)).not.toHaveProperty('outcomesToSee');
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'session_switched')).toHaveLength(2);

    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 2, nodeId: 'node-a', sessionId: firstSessionId });
    const resumed = await client.getProject(projectId);
    expect(resumed.focus.sessions.find((session) => session.sessionId === firstSessionId)).toMatchObject({
      status: 'active',
      activities: [expect.objectContaining({ exerciseId, phase: 'evaluated', arrivedWhileAway: true })],
    });
    expect(resumed.focus.sessions.find((session) => session.sessionId === firstSessionId)).not.toHaveProperty('outcomesToSee');
  }, 400_000);
});

// Acceptance test scritto dall'orchestratore PRIMA dell’implementazione di E20.
// Verifica il comportamento learner-facing tramite comandi, snapshot e cronologia pubblici;
// Postgres, web e worker sono reali e il provider controllato è il confine del modello.
// Harness basato su E19 e R09. L’implementer può adattarlo, annotando le modifiche senza
// indebolire il comportamento verificato.
//
// Ipotesi da adattare se il contratto differisce: il piano è leggibile con
// GET /api/review-plan e la memoria con GET /api/projects/:id/memory, come in V03;
// il terzo test-out espone `testOut.explainAgain`, si ignora con `request_test_out`
// e `next: true`, e si sceglie inviando `explainAgain` alla conversazione esistente;
// fermare un pretest con una domanda senza risposta conclude quella run e una nuova
// run ripropone il target non osservato.

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedTool = { name: string; args: object };
type ReviewPlan = {
  version: number;
  budgetSeconds: number;
  timeZone: string;
  totalEstimatedSeconds: number;
  projects: {
    projectId: string;
    items: { targetId: string; estimatedDurationSeconds: number; reason: string }[];
  }[];
};

const DAY = 86_400_000;
const performanceId = crypto.randomUUID();
const tutorScript: ScriptedTool[] = [];

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let endpointCredentialId = '';
let generated = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function itemFor(itemId: string, targetId: string, level: number): object {
  const common = {
    itemId,
    knowledgeTarget: targetId,
    targetRevision: '1',
    difficultyBand: 'intermediate',
    estimatedDurationSeconds: 45,
    version: 1,
    status: 'draft',
    level,
  };

  if (level === 2) {
    return {
      ...common,
      memoryMeasurement: 'recall',
      type: 'completion',
      prompt: `Quale join conserva le righe di sinistra? (${itemId})`,
      ordered: true,
      spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
    };
  }

  return {
    ...common,
    memoryMeasurement: 'none',
    type: 'multiple_choice',
    prompt: `Quale join conserva le righe di sinistra? (${itemId})`,
    options: [
      { id: 'o1', text: 'LEFT JOIN', correct: true },
      { id: 'o2', text: 'INNER JOIN', correct: false },
      { id: 'o3', text: 'CROSS JOIN', correct: false },
    ],
  };
}

async function allEvents(projectId: string): Promise<ProjectEvent[]> {
  const events: ProjectEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

// E20 change (decisions/E20.md): `refs.exerciseId` is optional in the event type; an evaluation event always carries it.
async function evaluationExerciseIds(projectId: string): Promise<string[]> {
  return (await allEvents(projectId)).flatMap((event) =>
    event.type === 'exercise_evaluation_completed' ? [event.refs.exerciseId ?? 'missing exerciseId'] : [],
  );
}

function evaluationViews(snapshot: ProjectSnapshot) {
  return (snapshot.exercises ?? []).flatMap((exercise) =>
    exercise.phase === 'evaluated'
      ? [{ exerciseId: exercise.exerciseId, evidenceId: exercise.evidence.evidenceId, outcome: exercise.evidence.outcome }]
      : [],
  );
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

// E20 change (decisions/E20.md): the memory is read at an explicit sequence, as in V03 (the route requires `atSeq`); the sequence itself is left out of the comparison,
// because the facts the test provokes move it while the memory read at it must stay as it was.
async function memoryOf(projectId: string): Promise<unknown> {
  const lastSeq = Math.max(0, ...(await allEvents(projectId)).map((event) => event.seq));
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as Record<string, unknown>;
  delete memory.atSeq;
  return memory;
}

async function approvedProject(topic: string): Promise<string> {
  const created = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Join e sottoquery', expectedCapabilities: 'Scrivere query' },
  });
  const projectId = created.projectId;

  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, {
    commandId: newCommandId(),
    expectedVersion: 0,
    performances: [{ id: performanceId, statement: 'Scrivere query' }],
  });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });

  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  const proposed = await client.getProject(projectId);
  const version = proposed.roadmap?.version;
  if (version === undefined) throw new Error('La roadmap proposta non è disponibile.');

  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: version });
  await expect.poll(async () => (await client.getProject(projectId)).pretest?.status, { timeout: 60_000 }).toBe('offered');
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);

  return projectId;
}

async function pretestQuestion(projectId: string, previous: readonly string[] = []): Promise<ExerciseView> {
  await expect.poll(async () => {
    const exerciseId = (await client.getProject(projectId)).pretest?.currentExerciseId;
    return Boolean(exerciseId && !previous.includes(exerciseId));
  }, { timeout: 60_000 }).toBe(true);

  const exerciseId = (await client.getProject(projectId)).pretest?.currentExerciseId;
  if (!exerciseId) throw new Error('Il pretest non ha pubblicato una domanda.');
  return client.getExercise(projectId, exerciseId);
}

async function testOutQuestion(projectId: string, next = false, previous: readonly string[] = []): Promise<ExerciseView> {
  const command = next
    ? { commandId: newCommandId(), conceptId: 'joins', next: true as const }
    : { commandId: newCommandId(), conceptId: 'joins' };

  await client.requestTestOut(projectId, command);
  await expect.poll(async () => {
    const exerciseId = (await client.getProject(projectId)).testOut?.currentExerciseId;
    return Boolean(exerciseId && !previous.includes(exerciseId));
  }, { timeout: 60_000 }).toBe(true);

  const exerciseId = (await client.getProject(projectId)).testOut?.currentExerciseId;
  if (!exerciseId) throw new Error('Il test-out non ha pubblicato una domanda.');
  return client.getExercise(projectId, exerciseId);
}

async function answer(projectId: string, exercise: ExerciseView, correct: boolean): Promise<Extract<ExerciseView, { phase: 'evaluated' }>> {
  if (exercise.item?.type !== 'completion') throw new Error('La prova attesa è un completamento L2.');

  await client.submitExerciseAnswer(projectId, {
    commandId: newCommandId(),
    exerciseId: exercise.exerciseId,
    answer: {
      kind: 'answer',
      response: {
        type: 'completion',
        answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }],
      },
    },
  });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 30_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, {
    commandId: newCommandId(),
    exerciseId: exercise.exerciseId,
    choice: 'effortful',
  });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');

  const evaluated = await client.getExercise(projectId, exercise.exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('La valutazione non è terminata.');
  return evaluated;
}

async function completeTestOut(projectId: string, correct: boolean): Promise<Extract<ExerciseView, { phase: 'evaluated' }>> {
  const exercise = await testOutQuestion(projectId);
  expect(exercise).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, item: { level: 2 } });

  const evaluated = await answer(projectId, exercise, correct);
  expect(evaluated.evidence.outcome).toBe(correct ? 'pass' : 'fail');
  await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
  return evaluated;
}

async function advanceDays(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'e20@example.test', password: 'a-long-e20-password' });
}

describe('E20 acceptance: l’offerta di ripasso non altera le prove scelte dal codice', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        const input = JSON.parse(body) as {
          model: string;
          tools: { function: { name: string } }[];
          messages: { role: string; content: string | { text?: string }[] }[];
        };
        let name = input.tools[0]!.function.name;
        const lastUserMessage = input.messages.findLast((message) => message.role === 'user')?.content;
        const text = typeof lastUserMessage === 'string'
          ? lastUserMessage
          : lastUserMessage?.map((part) => part.text ?? '').join('') ?? '';
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { itemId?: string; targetId?: string; level?: number; draft?: object }
          : {};
        let output: unknown;

        if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? {
            name: 'explain',
            args: {
              conceptId: 'joins',
              intent: 'Spiegare di nuovo il target senza valutare',
              presentation: { message: 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.' },
            },
          };
          name = next.name;
          output = next.args;
        } else if (name === 'propose_roadmap') {
          output = {
            version: '1',
            concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
            targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
            performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
          };
        } else if (name === 'submit_exercise_draft') {
          output = { item: itemFor(preparation.itemId ?? `e20-${++generated}`, preparation.targetId ?? 't1', preparation.level ?? 2) };
        } else if (name === 'submit_solver_feedback') {
          output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        } else if (name === 'submit_verdict') {
          output = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
        } else {
          output = {
            decision: 'keep',
            rationale: 'Il risolutore concorda.',
            unresolvedSubstantialIssue: false,
            item: preparation.draft,
          };
        }

        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({
          id: 'controlled',
          object: 'chat.completion.chunk',
          created: 1,
          model: input.model,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call-1',
                type: 'function',
                function: { name, arguments: JSON.stringify(output) },
              }],
            },
            finish_reason: null,
          }],
        })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Il provider controllato non è in ascolto.');

    environment = await createTestEnvironment({
      startWeb: true,
      startWorker: true,
      clock: { now: () => new Date(now) },
    });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'e20@example.test',
      password: 'a-long-e20-password',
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
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;

    for (const [role, model] of [
      ['roadmap_generator', 'roadmap'],
      ['exercise_generator', 'generator'],
      ['solver', 'solver'],
      ['reviewer', 'reviewer'],
      ['tutor', 'tutor'],
      ['continuity_summary', 'summary'],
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
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  it('dopo due non-pass offre il ripasso, si può ignorare per rispondere e scegliere la spiegazione senza effetti sulla prova', async () => {
    const projectId = await approvedProject('Offerta prima del terzo test-out');

    // Una risposta L2 corretta rende il target eleggibile al piano di review; dopo il tempo simulato
    // il target resta proposto anche quando il codice ripete la verifica con due esiti non-pass.
    const seedReceipt = await client.administerExercise(projectId, {
      commandId: newCommandId(),
      targetId: 't1',
      level: 2,
    });
    const seed = await client.getExercise(projectId, seedReceipt.refs.exerciseId!);
    expect(seed).toMatchObject({ phase: 'awaiting_answer', targetId: 't1', sessionId: null, item: { level: 2 } });
    expect((await answer(projectId, seed, true)).evidence.outcome).toBe('pass');
    await advanceDays(10);

    expect((await completeTestOut(projectId, false)).evidence.outcome).toBe('fail');
    expect((await completeTestOut(projectId, false)).evidence.outcome).toBe('fail');
    await advanceDays(10);

    const beforeOffer = await client.getProject(projectId);
    const planBeforeOffer = await reviewPlan();
    const dueItems = planBeforeOffer.projects
      .filter((entry) => entry.projectId === projectId)
      .flatMap((entry) => entry.items);
    expect(dueItems.some((item) => item.targetId === 't1')).toBe(true);
    const memoryBeforeOffer = await memoryOf(projectId);
    const evaluationsBeforeOffer = await evaluationExerciseIds(projectId);
    const exerciseIdsBeforeOffer = (beforeOffer.exercises ?? []).map((exercise) => exercise.exerciseId);
    const classificationsBeforeOffer = beforeOffer.pretest?.classifications ?? {};

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.explainAgain, { timeout: 60_000 })
      .toMatchObject({ label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 });

    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({
      status: 'running',
      currentExerciseId: null,
      explainAgain: { label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 },
      targets: [{ targetId: 't1', targetRevision: '1', requiredLevel: 2, exerciseId: null, outcome: null }],
    });
    expect((offered.exercises ?? []).map((exercise) => exercise.exerciseId)).toEqual(exerciseIdsBeforeOffer);
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeOffer);
    expect(offered.pretest?.classifications ?? {}).toEqual(classificationsBeforeOffer);
    expect(await reviewPlan()).toEqual(planBeforeOffer);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);

    // Ignorare l’offerta apre la prova pianificata, senza valutarla, completare il test-out o classificare il nodo.
    const third = await testOutQuestion(projectId, true);
    expect(third).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, item: { level: 2 } });
    const afterIgnore = await client.getProject(projectId);
    expect(afterIgnore.testOut).toMatchObject({ status: 'running', currentExerciseId: third.exerciseId, explainAgain: null });
    expect((afterIgnore.exercises ?? []).map((exercise) => exercise.exerciseId)).toHaveLength(exerciseIdsBeforeOffer.length + 1);
    expect(evaluationViews(afterIgnore)).toEqual(evaluationViews(beforeOffer));
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeOffer);
    expect(afterIgnore.pretest?.classifications ?? {}).toEqual(classificationsBeforeOffer);
    // E20 change (decisions/E20.md): V03 keeps a target engaged in an open trial out of the plan (review-plan.ts, «a target engaged in an open administration ... stays out of the queue»),
    // so the trial the learner asked for takes t1 out of today's queue; the offer did not (asserted above) and nothing else of the plan moves:
    // every other item of every project of the account stays as it was, in the same order (FIXE20).
    const planWhileOpen = await reviewPlan();
    const itemsBesides = (plan: ReviewPlan, excluded: string | null) => plan.projects.flatMap((entry) => entry.items
      .filter((item) => !(entry.projectId === projectId && item.targetId === excluded))
      .map((item) => ({ projectId: entry.projectId, ...item })));
    expect({ budgetSeconds: planWhileOpen.budgetSeconds, timeZone: planWhileOpen.timeZone }).toEqual({ budgetSeconds: planBeforeOffer.budgetSeconds, timeZone: planBeforeOffer.timeZone });
    expect(itemsBesides(planWhileOpen, null).filter((item) => item.projectId === projectId).map((item) => item.targetId)).not.toContain('t1');
    expect(itemsBesides(planWhileOpen, 't1')).toEqual(itemsBesides(planBeforeOffer, 't1'));
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);

    // La terza risposta è valutata normalmente; il non-pass consecutivo ripropone l’offerta prima della prova successiva.
    expect((await answer(projectId, third, false)).evidence.outcome).toBe('fail');
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
    await advanceDays(10);

    const beforeChoice = await client.getProject(projectId);
    const planBeforeChoice = await reviewPlan();
    const memoryBeforeChoice = await memoryOf(projectId);
    const evaluationsBeforeChoice = await evaluationExerciseIds(projectId);
    const exerciseIdsBeforeChoice = (beforeChoice.exercises ?? []).map((exercise) => exercise.exerciseId);
    const classificationsBeforeChoice = beforeChoice.pretest?.classifications ?? {};

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.explainAgain, { timeout: 60_000 })
      .toMatchObject({ label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 });
    const offeredForChoice = await client.getProject(projectId);
    expect(offeredForChoice.testOut).toMatchObject({ status: 'running', currentExerciseId: null });
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeChoice);
    expect(offeredForChoice.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);
    expect(await reviewPlan()).toEqual(planBeforeChoice);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeChoice);

    // Scegliere l’offerta riusa la conversazione: il Tutor spiega, ma non valuta né amministra prove.
    const activation = await client.activateSession(projectId, {
      commandId: newCommandId(),
      expectedActivationVersion: offeredForChoice.focus.activationVersion,
      nodeId: 'joins',
    });
    const focused = await client.getProject(projectId);
    tutorScript.length = 0;
    tutorScript.push({
      name: 'explain',
      args: {
        conceptId: 'joins',
        intent: 'Spiegare di nuovo il target senza valutare',
        presentation: { message: 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.' },
      },
    });
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(),
      sessionId: activation.refs.sessionId!,
      expectedActivationVersion: focused.focus.activationVersion,
      text: 'Spiegami di nuovo questo.',
      explainAgain: offeredForChoice.testOut!.explainAgain!,
    });
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.conversation?.status === 'idle'
        && snapshot.conversation.entries.some((entry) => entry.author === 'tutor' && entry.action === 'explain');
    }, { timeout: 60_000 }).toBe(true);

    const afterChoice = await client.getProject(projectId);
    expect(afterChoice.conversation?.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
    expect(afterChoice.testOut).toMatchObject({ status: 'running', currentExerciseId: null });
    expect((afterChoice.exercises ?? []).map((exercise) => exercise.exerciseId)).toEqual(exerciseIdsBeforeChoice);
    expect(evaluationViews(afterChoice)).toEqual(evaluationViews(beforeChoice));
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeChoice);
    expect(afterChoice.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);
    expect(await reviewPlan()).toEqual(planBeforeChoice);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeChoice);

    const fourth = await testOutQuestion(projectId, true);
    const afterExplanationTrial = await client.getProject(projectId);
    expect(afterExplanationTrial.testOut).toMatchObject({
      status: 'running',
      currentExerciseId: fourth.exerciseId,
      explainAgain: null,
    });
    expect(evaluationViews(afterExplanationTrial)).toEqual(evaluationViews(beforeChoice));
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeChoice);
    expect(afterExplanationTrial.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);

    expect((await answer(projectId, fourth, true)).evidence.outcome).toBe('pass');
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
  }, 900_000);

  it('interrompere un pretest senza risposta non crea un esito né una classificazione, e il target viene riproposto', async () => {
    const projectId = await approvedProject('Pretest interrotto prima della risposta');

    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const first = await pretestQuestion(projectId);
    expect(first).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, phase: 'awaiting_answer', item: { level: 2 } });

    const evaluationsBeforeStop = await evaluationExerciseIds(projectId);
    await client.stopPretest(projectId, { commandId: newCommandId() });
    await expect.poll(async () => {
      const pretest = (await client.getProject(projectId)).pretest;
      return pretest?.status === 'concluded' && pretest.conclusionReason === 'stopped';
    }, { timeout: 60_000 }).toBe(true);

    const stopped = await client.getProject(projectId);
    expect(stopped.pretest).toMatchObject({ status: 'concluded', conclusionReason: 'stopped', answered: 0, currentExerciseId: null });
    expect(stopped.pretest?.classifications.t1).toBeUndefined();
    expect(await client.getExercise(projectId, first.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeStop);

    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const repeated = await pretestQuestion(projectId, [first.exerciseId]);
    expect(repeated.exerciseId).not.toBe(first.exerciseId);
    expect(repeated).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, phase: 'awaiting_answer', item: { level: 2 } });

    const resumed = await client.getProject(projectId);
    expect(resumed.pretest).toMatchObject({ status: 'running', answered: 0, currentExerciseId: repeated.exerciseId });
    expect(resumed.pretest?.classifications.t1).toBeUndefined();
    expect(await client.getExercise(projectId, first.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await client.getExercise(projectId, repeated.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await evaluationExerciseIds(projectId)).toEqual(evaluationsBeforeStop);
  }, 180_000);
});

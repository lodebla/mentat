// Acceptance tests written by the orchestrator BEFORE the implementation of V04.
// The implementer may adapt them, but every change must be justified under
// «Modifiche ai test di acceptance» in decisions/V04.md without weakening the behaviour asserted here.
// Assumptions to adapt: V03's GET /api/review-plan shape, plus quickReviewAvailable and persisted sessions[];
// POST /api/projects/:id/commands/start_quick_review returns an explained no_eligible_review result or a
// session ref; POST /api/projects/:id/commands/continue_review takes reviewSessionId. Review sessions expose
// mode, status, budget, targetIds and reviewIds. Project history records review_plan_versioned,
// review_session_started and review_continuation_started facts. The fixture uses L2 recall items rather than
// V03's L1/non-recall item so advancing the injected clock can produce a non-empty plan.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import type { ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';

const DAY = 86_400_000;
const TARGET_IDS = ['t1', 't2', 't3'];
const performanceId = crypto.randomUUID();

type PlanItem = { targetId: string; estimatedDurationSeconds: number; reason: string };
type ReviewSession = {
  sessionId: string;
  projectId: string;
  mode: 'ordinary' | 'quick' | 'voluntary';
  status: 'active' | 'completed';
  budgetSeconds: number;
  estimatedDurationSeconds: number;
  budgetExceeded: boolean;
  targetIds: string[];
  reviewIds: string[];
  startedAt: string;
  parentSessionId?: string;
  budgetNotice?: string | null;
};
type ReviewPlan = {
  version: number;
  budgetSeconds: number;
  timeZone: string;
  totalEstimatedSeconds: number;
  projects: { projectId: string; status: 'proposed' | 'started' | 'completed'; items: PlanItem[] }[];
  quickReviewAvailable: boolean;
  quickReviewProjectId: string | null;
  sessions: ReviewSession[];
};
type CommandReply = {
  outcome?: 'no_eligible_review' | 'started';
  message?: string;
  refs?: Record<string, string>;
  budgetSeconds?: number;
  estimatedDurationSeconds?: number;
  targetIds?: string[];
  reviewIds?: string[];
};
type ReviewHistoryEvent = {
  type: string;
  eventId: string;
  seq: number;
  occurredAt: string;
  causedBy?: string;
  data: Record<string, unknown>;
};
type ProviderInput = {
  model: string;
  tools: { function: { name: string } }[];
  messages: { role: string; content: string | { text?: string }[] }[];
};

let now = new Date('2026-01-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const recallItem = {
  itemId: 'v04-recall',
  knowledgeTarget: 't1',
  targetRevision: '1',
  memoryMeasurement: 'recall',
  difficultyBand: 'intermediate',
  level: 2,
  type: 'completion',
  prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
  estimatedDurationSeconds: 60,
  version: 1,
  status: 'draft',
};

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as {
          itemId?: string;
          targetId?: string;
          targetRevision?: string;
          draft?: object;
        }
      : {};
    let output: unknown;

    if (name === 'propose_roadmap') {
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({
          id,
          conceptId: 'joins',
          revision: '1',
          statement: `Spiegare ${id}`,
          requiredLevel: 2,
        })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'summary') {
      output = { summary: 'Stavamo ripassando le join.' };
    } else if (input.model === 'tutor') {
      name = 'explain';
      output = {
        conceptId: 'joins',
        intent: 'Commentare il ripasso',
        presentation: { message: 'Rivediamo insieme questo passaggio.' },
      };
    } else if (name === 'submit_exercise_draft') {
      output = {
        item: {
          ...recallItem,
          itemId: preparation.itemId ?? recallItem.itemId,
          knowledgeTarget: preparation.targetId ?? 't1',
          targetRevision: preparation.targetRevision ?? '1',
        },
      };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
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
        delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] },
        finish_reason: null,
      }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

describe('V04 acceptance: quick reviews stay within two minutes and more review requires an explicit choice', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(async ({ task }) => {
    cookie = '';
    now = new Date('2026-01-02T03:04:05.000Z');
    environment = await createTestEnvironment({
      startWeb: true,
      startWorker: true,
      clock: { now: () => now },
      // The days travelled make recalls due; they are not a return after a pause (V07), so this instance's pause is beyond them.
      // «Ripassa ancora» runs with the default pause instead: its plan is a real return's (V07 review F2).
      ...(task.name.startsWith('finishes the ordinary plan without auto-continuing') ? {} : { limits: { significantPauseHours: 24 * 3650 } }),
    });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'v04@example.test',
      password: 'a-long-v04-password',
      birthYear: 1990,
    });
    await environment.runCli(
      ['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'],
      `${providerUrl}\n`,
    );
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as {
      credentialId: string;
      kind: string;
    }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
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

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  });

  async function approvedProject(topic: string): Promise<string> {
    const project = await client.createProject({
      commandId: newCommandId(),
      topic,
      goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' },
    });
    const projectId = project.projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, {
      commandId: newCommandId(),
      expectedVersion: 0,
      performances: [{ id: performanceId, statement: 'Scrivere query' }],
    });
    await client.generateRoadmap(projectId, {
      commandId: newCommandId(),
      expectedPerformanceVersion: 1,
    });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    await client.approveRoadmap(projectId, {
      commandId: newCommandId(),
      expectedVersion: proposed.roadmap!.version,
    });

    const preparations: Awaited<ReturnType<MentatClient['prepareExercise']>>[] = [];
    for (const targetId of TARGET_IDS) {
      preparations.push(await client.prepareExercise(projectId, {
        commandId: newCommandId(),
        targetId,
        level: 2,
      }));
    }
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every((preparation) =>
        snapshot.exercisePreparations?.find(({ workId }) => workId === preparation.workId)?.status === 'admitted',
      );
    }, { timeout: 90_000 }).toBe(true);
    return projectId;
  }

  /**
   * Waits until Exercises has filled the pool of the approved project in the background: the worker schedules every preparation of an
   * unlocked node in one transaction (beyond the ones the test asked for), then each completes on its own, with no command behind it.
   * Once none is pending nothing else is recorded on the project until the learner acts.
   */
  async function settledPool(projectId: string): Promise<void> {
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > TARGET_IDS.length && preparations.every(({ status }) => status !== 'pending');
    }, { timeout: 90_000 }).toBe(true);
  }

  async function addDueReviews(projectId: string): Promise<void> {
    const activation = await client.activateSession(projectId, {
      commandId: newCommandId(),
      expectedActivationVersion: 0,
      nodeId: 'joins',
    });
    for (const targetId of TARGET_IDS) {
      const administered = await client.administerExercise(projectId, {
        commandId: newCommandId(),
        targetId,
        level: 2,
      });
      const exerciseId = administered.refs.exerciseId!;
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await client.submitExerciseAnswer(projectId, {
        commandId: newCommandId(),
        exerciseId,
        answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
      });
      await client.closeExerciseDifficulty(projectId, {
        commandId: newCommandId(),
        exerciseId,
        choice: 'easy',
      });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    }
    expect(activation.refs.sessionId).toBeTruthy();
  }

  async function travel(days: number): Promise<void> {
    now = new Date(now.getTime() + days * DAY);
    await environment!.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'v04@example.test', password: 'a-long-v04-password' });
  }

  async function planOf(): Promise<ReviewPlan> {
    const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
    expect(response.status).toBe(200);
    return await response.json() as ReviewPlan;
  }

  async function memoryOf(projectId: string): Promise<unknown> {
    // V02: the historical read of memory is bound to a recorded sequence; the current memory is the one at the latest.
    const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${(await client.getProject(projectId)).asOfSeq}`);
    expect(response.status).toBe(200);
    // The memory it holds, not the log position it is read at: a plan version is a fact of the history (review_plan_versioned).
    return (await response.json() as { memory: unknown }).memory;
  }

  async function projectCommand(projectId: string, command: string, body: object): Promise<Response> {
    return authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/commands/${command}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function eventsOf(projectId: string): Promise<ReviewHistoryEvent[]> {
    const events: ProjectEvent[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      events.push(...page.events);
      if (page.nextBefore === null) break;
      before = page.nextBefore;
    }
    return events as unknown as ReviewHistoryEvent[];
  }

  function exercisesInSession(snapshot: ProjectSnapshot, sessionId: string) {
    return (snapshot.exercises ?? []).filter((exercise) => exercise.sessionId === sessionId);
  }

  it('keeps the quick option available when the queue is empty, then takes only the head project within two minutes', async () => {
    const emptyProjectId = await approvedProject('Coda senza review');
    // The window below asserts that nothing at all is recorded on this project: the background refill must be over first.
    await settledPool(emptyProjectId);
    const emptyPlan = await planOf();
    expect(emptyPlan.projects.flatMap(({ items }) => items)).toEqual([]);
    expect(emptyPlan.quickReviewAvailable).toBe(true);

    const emptyProjectBefore = await client.getProject(emptyProjectId);
    const emptyMemoryBefore = await memoryOf(emptyProjectId);
    const noReviewCommand = { commandId: newCommandId() };
    const noReviewResponse = await projectCommand(emptyProjectId, 'start_quick_review', noReviewCommand);
    expect(noReviewResponse.status).toBeLessThan(300);
    const noReviewResult = await noReviewResponse.json() as CommandReply;
    expect(noReviewResult).toMatchObject({
      outcome: 'no_eligible_review',
      message: expect.any(String),
    });
    expect(noReviewResult.message?.trim()).toBeTruthy();
    expect(noReviewResult.refs).toBeUndefined();

    const afterNoReview = await client.getProject(emptyProjectId);
    const noReviewPlanAfterFirstCall = await planOf();
    expect(noReviewPlanAfterFirstCall.quickReviewAvailable).toBe(true);
    expect(noReviewPlanAfterFirstCall.sessions).toEqual([]);
    expect(afterNoReview.exercises ?? []).toEqual(emptyProjectBefore.exercises ?? []);
    expect(await memoryOf(emptyProjectId)).toEqual(emptyMemoryBefore);

    const retryResponse = await projectCommand(emptyProjectId, 'start_quick_review', noReviewCommand);
    expect(retryResponse.status).toBe(noReviewResponse.status);
    expect(await retryResponse.json()).toEqual(noReviewResult);
    const emptyProjectEvents = (await eventsOf(emptyProjectId)).filter((event) => event.seq > emptyProjectBefore.asOfSeq);
    // Nothing at all is recorded on the project between the first call and the snapshot after its retry (listed first, for the failure).
    expect(emptyProjectEvents.filter((event) => event.seq > afterNoReview.asOfSeq).map(({ type, causedBy }) => ({ type, causedBy }))).toEqual([]);
    expect((await client.getProject(emptyProjectId)).asOfSeq).toBe(afterNoReview.asOfSeq);
    // Neither the original command nor its retry may add any project fact, from the snapshot before the first call.
    expect(emptyProjectEvents.filter(({ causedBy }) => causedBy === noReviewCommand.commandId)).toEqual([]);
    expect(emptyProjectEvents.filter(({ type }) =>
      type.startsWith('review_') || type.startsWith('exercise_administered') || type === 'session_switched' ||
      type === 'exercise_answer_submitted' || type === 'exercise_evaluation_completed',
    )).toEqual([]);

    const firstProjectId = await approvedProject('Prima priorità');
    await addDueReviews(firstProjectId);
    const secondProjectId = await approvedProject('Seconda priorità');
    await addDueReviews(secondProjectId);
    await travel(30);

    const plan = await planOf();
    expect(plan.projects.length).toBeGreaterThanOrEqual(2);
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);
    const queuedProjects = plan.projects.filter(({ items }) => items.length > 0);
    const head = queuedProjects[0]!;
    expect(plan.quickReviewProjectId).toBe(head.projectId);
    expect(head.items.length).toBeGreaterThanOrEqual(3);
    const expectedTargets = head.items.slice(0, 2).map(({ targetId }) => targetId);
    const expectedDuration = head.items.slice(0, 2).reduce((sum, item) => sum + item.estimatedDurationSeconds, 0);
    expect(expectedDuration).toBeLessThanOrEqual(120);

    const memoryBeforeQuickStart = await memoryOf(head.projectId);
    const activityBeforeQuickStart = await client.getStudyActivity();
    const quickCommand = { commandId: newCommandId() };
    const quickResponse = await projectCommand(head.projectId, 'start_quick_review', quickCommand);
    expect(quickResponse.status).toBeLessThan(300);
    const quickResult = await quickResponse.json() as CommandReply;
    expect(quickResult).toMatchObject({
      outcome: 'started',
      refs: { sessionId: expect.any(String) },
      budgetSeconds: 120,
      estimatedDurationSeconds: expectedDuration,
      targetIds: expectedTargets,
    });

    const quickSessionId = quickResult.refs!.sessionId!;
    const retryQuickResponse = await projectCommand(head.projectId, 'start_quick_review', quickCommand);
    expect(retryQuickResponse.status).toBe(quickResponse.status);
    expect(await retryQuickResponse.json()).toEqual(quickResult);

    const planAfterQuickStart = await planOf();
    expect(planAfterQuickStart.budgetSeconds).toBe(plan.budgetSeconds);
    expect(planAfterQuickStart.totalEstimatedSeconds).toBeLessThanOrEqual(planAfterQuickStart.budgetSeconds);
    const quickSession = planAfterQuickStart.sessions.find(({ sessionId }) => sessionId === quickSessionId)!;
    expect(quickSession).toMatchObject({
      projectId: head.projectId,
      mode: 'quick',
      status: 'active',
      budgetSeconds: 120,
      budgetExceeded: false,
      targetIds: expectedTargets,
      estimatedDurationSeconds: expectedDuration,
    });
    expect(quickSession.reviewIds.length).toBeGreaterThan(0);
    expect(quickSession.startedAt).toBeTruthy();

    const quickProjectSnapshot = await client.getProject(head.projectId);
    expect(exercisesInSession(quickProjectSnapshot, quickSessionId).every((exercise) => exercise.phase === 'awaiting_answer')).toBe(true);
    expect(await memoryOf(head.projectId)).toEqual(memoryBeforeQuickStart);

    const quickEvents = await eventsOf(head.projectId);
    const quickFacts = quickEvents.filter((event) =>
      event.type === 'review_session_started' &&
      event.data.mode === 'quick' &&
      event.data.sessionId === quickSessionId,
    );
    expect(quickFacts).toHaveLength(1);
    expect(quickFacts[0]).toMatchObject({
      occurredAt: expect.any(String),
      data: {
        mode: 'quick',
        sessionId: quickSessionId,
        budgetSeconds: 120,
        targetIds: expectedTargets,
        reviewIds: quickSession.reviewIds,
      },
    });

    // V06: starting the lampo is not study, a saved answer in it is, on the reviewed target and caused by the answer command.
    expect((await client.getStudyActivity()).lastStudyActivity).toEqual(activityBeforeQuickStart.lastStudyActivity);
    const lampoExercise = exercisesInSession(quickProjectSnapshot, quickSessionId)[0]!;
    const lampoAnswer = {
      commandId: newCommandId(),
      exerciseId: lampoExercise.exerciseId,
      answer: { kind: 'answer' as const, response: { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    };
    await client.submitExerciseAnswer(head.projectId, lampoAnswer);
    const afterLampoAnswer = await client.getStudyActivity();
    expect(afterLampoAnswer.lastStudyActivity).toMatchObject({ kind: 'exercise_answered', projectId: head.projectId, targetIds: [lampoExercise.targetId] });
    expect(afterLampoAnswer.lastStudyActivity!.activityId).not.toBe(activityBeforeQuickStart.lastStudyActivity?.activityId);
    const lampoActivities = (await eventsOf(head.projectId)).filter((event) => event.type === 'study_activity_recorded' && event.causedBy === lampoAnswer.commandId);
    expect(lampoActivities).toHaveLength(1);
  }, 600_000);

  it('finishes the ordinary plan without auto-continuing, and records a voluntary over-budget continuation only on choice', async () => {
    const projectId = await approvedProject('Ripassa ancora');
    await addDueReviews(projectId);

    const durationResponse = await authenticatedFetch(`${environment!.baseUrl}/api/commands/set_review_duration`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: newCommandId(), minutes: 1 }),
    });
    expect(durationResponse.status).toBeLessThan(300);
    await expect.poll(async () => (await planOf()).budgetSeconds).toBe(60);
    await travel(30);

    const plan = await planOf();
    expect(plan.budgetSeconds).toBe(60);
    // V07: thirty days after the study, today's plan is a real return's.
    expect((plan as { reentry?: unknown }).reentry).toBeTruthy();
    const projectPlan = plan.projects.find(({ projectId: id }) => id === projectId)!;
    expect(projectPlan.items).toHaveLength(1);
    const ordinaryItem = projectPlan.items[0]!;
    const memoryBeforeStart = await memoryOf(projectId);
    const projectBeforeStart = await client.getProject(projectId);

    const startResponse = await projectCommand(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version });
    expect(startResponse.status).toBeLessThan(300);
    const startResult = await startResponse.json() as CommandReply;
    const ordinarySessionId = startResult.refs!.sessionId!;

    await expect.poll(async () =>
      (await planOf()).sessions.find(({ sessionId }) => sessionId === ordinarySessionId)?.status ?? null,
    ).toBe('active');
    const planWithOrdinarySession = await planOf();
    const ordinarySession = planWithOrdinarySession.sessions.find(({ sessionId }) => sessionId === ordinarySessionId)!;
    expect(ordinarySession).toMatchObject({
      projectId,
      mode: 'ordinary',
      status: 'active',
      budgetSeconds: 60,
      budgetExceeded: false,
      targetIds: [ordinaryItem.targetId],
    });
    expect(ordinarySession.reviewIds.length).toBeGreaterThan(0);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeStart);

    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return exercisesInSession(snapshot, ordinarySessionId)
        .find(({ targetId }) => targetId === ordinaryItem.targetId)?.phase ?? null;
    }, { timeout: 60_000 }).toBe('awaiting_answer');

    const startedSnapshot = await client.getProject(projectId);
    const reviewExercise = exercisesInSession(startedSnapshot, ordinarySessionId)
      .find(({ targetId }) => targetId === ordinaryItem.targetId)!;
    expect(reviewExercise.phase).toBe('awaiting_answer');
    const eventsAfterStart = await eventsOf(projectId);
    expect(eventsAfterStart.filter((event) =>
      event.seq > projectBeforeStart.asOfSeq &&
      ['exercise_answer_submitted', 'exercise_evaluation_completed', 'review_completed'].includes(event.type),
    )).toEqual([]);

    await client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(),
      exerciseId: reviewExercise.exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
    });
    await client.closeExerciseDifficulty(projectId, {
      commandId: newCommandId(),
      exerciseId: reviewExercise.exerciseId,
      choice: 'easy',
    });
    await expect.poll(async () => (await client.getExercise(projectId, reviewExercise.exerciseId)).phase, {
      timeout: 60_000,
    }).toBe('evaluated');

    const evaluated = await client.getExercise(projectId, reviewExercise.exerciseId);
    if (evaluated.phase !== 'evaluated') throw new Error('The review answer was not evaluated.');
    expect(evaluated.evidence).toMatchObject({ recallOutcome: 'success', fsrsRating: 3 });

    // V03: a review ends with «Prossimo ripasso» on its last item (plan_completed), never by itself; nothing else follows from it.
    const lastReview = (await client.getProject(projectId)).review!;
    const closing = await projectCommand(projectId, 'next_review', { commandId: newCommandId(), reviewId: lastReview.reviewId, expectedVersion: lastReview.version });
    expect(closing.status).toBeLessThan(300);
    await expect.poll(async () =>
      (await planOf()).sessions.find(({ sessionId }) => sessionId === ordinarySessionId)?.status ?? null,
    ).toBe('completed');
    const completedPlan = await planOf();
    expect(completedPlan.sessions.some(({ mode }) => mode === 'voluntary')).toBe(false);
    expect(completedPlan.projects.every(({ status }) => status !== 'proposed')).toBe(true);
    expect(completedPlan.quickReviewProjectId).toBe(projectId);

    const eventsBeforeChoice = await eventsOf(projectId);
    expect(eventsBeforeChoice.filter((event) => event.type === 'review_continuation_started')).toEqual([]);
    const planFact = eventsBeforeChoice.find((event) => event.type === 'review_plan_versioned');
    expect(planFact).toBeDefined();
    expect(planFact?.occurredAt).toBeTruthy();
    expect(JSON.stringify(planFact?.data)).toContain(ordinaryItem.targetId);

    const memoryBeforeContinuation = await memoryOf(projectId);
    const projectBeforeContinuation = await client.getProject(projectId);
    const continuationCommand = { commandId: newCommandId(), reviewSessionId: ordinarySessionId };
    const continuationResponse = await projectCommand(projectId, 'continue_review', continuationCommand);
    expect(continuationResponse.status).toBeLessThan(300);
    const continuationResult = await continuationResponse.json() as CommandReply;
    expect(continuationResult.outcome).toBe('started');
    const voluntarySessionId = continuationResult.refs!.sessionId!;

    const retryContinuationResponse = await projectCommand(projectId, 'continue_review', continuationCommand);
    expect(retryContinuationResponse.status).toBe(continuationResponse.status);
    expect(await retryContinuationResponse.json()).toEqual(continuationResult);

    const finalPlan = await planOf();
    const voluntarySession = finalPlan.sessions.find(({ sessionId }) => sessionId === voluntarySessionId)!;
    expect(voluntarySession).toMatchObject({
      projectId,
      mode: 'voluntary',
      status: 'active',
      budgetSeconds: 60,
      budgetExceeded: true,
      parentSessionId: ordinarySessionId,
    });
    expect(voluntarySession.targetIds.length).toBeGreaterThan(0);
    expect(voluntarySession.targetIds).not.toContain(ordinaryItem.targetId);
    expect(voluntarySession.budgetNotice?.trim()).toBeTruthy();
    expect(voluntarySession.reviewIds.length).toBeGreaterThan(0);
    expect(voluntarySession.startedAt).toBeTruthy();
    expect(await memoryOf(projectId)).toEqual(memoryBeforeContinuation);

    const continuationProjectSnapshot = await client.getProject(projectId);
    expect(exercisesInSession(continuationProjectSnapshot, voluntarySessionId).every((exercise) => exercise.phase === 'awaiting_answer')).toBe(true);
    const eventsAfterChoice = await eventsOf(projectId);
    const ordinaryFact = eventsAfterChoice.find((event) =>
      event.type === 'review_session_started' &&
      event.data.mode === 'ordinary' &&
      event.data.sessionId === ordinarySessionId,
    );
    expect(ordinaryFact).toMatchObject({
      occurredAt: expect.any(String),
      data: {
        mode: 'ordinary',
        sessionId: ordinarySessionId,
        reviewIds: ordinarySession.reviewIds,
        targetIds: ordinarySession.targetIds,
      },
    });
    const voluntaryFacts = eventsAfterChoice.filter((event) =>
      event.type === 'review_continuation_started' &&
      event.data.sessionId === voluntarySessionId,
    );
    expect(voluntaryFacts).toHaveLength(1);
    expect(voluntaryFacts[0]).toMatchObject({
      occurredAt: expect.any(String),
      data: {
        mode: 'voluntary',
        sessionId: voluntarySessionId,
        parentSessionId: ordinarySessionId,
        budgetSeconds: 60,
        budgetExceeded: true,
        reviewIds: voluntarySession.reviewIds,
        targetIds: voluntarySession.targetIds,
      },
    });
    expect(eventsAfterChoice.filter((event) =>
      event.seq > projectBeforeContinuation.asOfSeq &&
      ['exercise_answer_submitted', 'exercise_evaluation_completed', 'review_completed'].includes(event.type),
    )).toEqual([]);
  }, 600_000);
});

// File: tests/V05-acceptance.test.ts
// Acceptance test di V05: due scenari learner-facing via API pubblica: la conversazione fra prove non
// crea prove o risultati; dopo due non-pass, l’offerta apre una spiegazione non valutata
// prima che il codice presenti la prova prevista.
//
// Ipotesi adattate al contratto effettivo (V03/V04/E20; modifiche in decisions/V05.md):
// - il piano è esposto da GET /api/review-plan, con projects[].items[] e sessions[], come in V03/V04;
// - POST /commands/start_review con { commandId, expectedPlanVersion } restituisce refs.sessionId; la sessione avviata
//   usa lo stesso sessionId per esercizi e conversazione Tutor;
// - POST /commands/next_review con { commandId, reviewId, expectedVersion } (la review della sessione, dallo snapshot)
//   fa scegliere al codice la prova successiva ed emette exercise_administered; dopo l’ultima prova chiude la review;
// - la sessione espone explainAgain con la stessa forma di TestOutView.explainAgain; la scelta
//   passa a sendTutorMessage con explainAgain e il Tutor risponde via explain o artifact;
// - due non-pass consecutivi nelle sessioni di review dello stesso target e livello attivano
//   l’offerta prima della terza prova; iniziare una sessione con l’offerta non somministra la prova.

import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedTool = { name: string; args: object };
type ProviderInput = {
  model: string;
  tools: { function: { name: string } }[];
  messages: { role: string; content?: string | { text?: string }[] | null }[];
};

/**
 * The learner message a Tutor turn answers: the last conversation entry of the turn's context (the first user message, JSON between the
 * untrusted-data markers) when the learner wrote it. A return turn after an evaluation carries `evento` and answers no message, so it
 * never takes a step scripted for a message. Assistant messages carrying only tool calls have no content.
 */
function turnMessage(input: ProviderInput): string {
  const first = input.messages.find((message) => message.role === 'user')?.content;
  const raw = typeof first === 'string' ? first : (first ?? []).map((part) => part.text ?? '').join('');
  const context = JSON.parse(raw.slice(raw.indexOf('{'), raw.lastIndexOf('}') + 1)) as Record<string, unknown>;
  if ('evento' in context) return '';
  const last = (context.conversation as { entries?: { author?: string; text?: string }[] } | undefined)?.entries?.at(-1);
  return last?.author === 'learner' ? last.text ?? '' : '';
}
type PreparationRequest = {
  itemId?: string;
  targetId?: string;
  targetRevision?: string;
  level?: number;
  draft?: object;
};
type ExplainAgainOffer = NonNullable<NonNullable<ProjectSnapshot['testOut']>['explainAgain']>;
type PlanItem = { targetId: string; estimatedDurationSeconds: number; reason: string };
type ReviewSession = {
  sessionId: string;
  projectId: string;
  mode: 'ordinary' | 'quick' | 'voluntary';
  status: 'active' | 'completed';
  targetIds: string[];
  reviewIds: string[];
  explainAgain?: ExplainAgainOffer | null;
};
type ReviewPlan = {
  version: number;
  budgetSeconds: number;
  timeZone: string;
  totalEstimatedSeconds: number;
  projects: { projectId: string; items: PlanItem[] }[];
  sessions: ReviewSession[];
};

const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();
// The scripted steps of a Tutor turn, each for the request that carries the learner message `when`: a background turn (the return turn
// after an evaluation) never consumes them and answers with the default explain. Only scripted steps are recorded in `tutorToolCalls`.
const tutorScript: (ScriptedTool & { when: string })[] = [];
const tutorToolCalls: string[] = [];

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment | undefined;
let server: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function itemFor(itemId: string, targetId: string, targetRevision: string, level: number): object {
  return {
    itemId,
    knowledgeTarget: targetId,
    targetRevision,
    memoryMeasurement: 'recall',
    difficultyBand: 'intermediate',
    level,
    type: 'completion',
    prompt: `Quale join conserva le righe di sinistra? (${itemId})`,
    ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
    estimatedDurationSeconds: 45,
    version: 1,
    status: 'draft',
  };
}

function tutorExplain(message = 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.'): ScriptedTool {
  return {
    name: 'explain',
    args: {
      conceptId: 'joins',
      intent: 'Spiegare il target senza valutare',
      presentation: { message },
    },
  };
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    const lastUserMessage = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
    const text = typeof lastUserMessage === 'string'
      ? lastUserMessage
      : lastUserMessage.map((part) => part.text ?? '').join('');
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(text) as PreparationRequest
      : {};
    let output: unknown;

    if (input.model === 'tutor') {
      const transcript = turnMessage(input);
      const index = transcript ? tutorScript.findIndex((step) => transcript.includes(step.when)) : -1;
      const next = index >= 0 ? tutorScript.splice(index, 1)[0]! : tutorExplain();
      name = next.name;
      output = next.args;
      if (index >= 0) tutorToolCalls.push(name);
    } else if (name === 'propose_roadmap') {
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((targetId) => ({
          id: targetId,
          conceptId: 'joins',
          revision: '1',
          statement: `Spiegare ${targetId}`,
          requiredLevel: 2,
        })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (name === 'submit_exercise_draft') {
      output = {
        item: itemFor(
          preparation.itemId ?? `v05-item-${++generated}`,
          preparation.targetId ?? 't1',
          preparation.targetRevision ?? '1',
          preparation.level ?? 2,
        ),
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

async function waitForEvent(projectId: string, after: number, name: string): Promise<string> {
  const response = await authenticatedFetch(
    `${environment!.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`,
    { signal: AbortSignal.timeout(60_000) },
  );
  if (!response.ok || !response.body) throw new Error(`Could not open event stream: ${response.status}`);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Event stream closed before ${name}: ${transcript}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
    return transcript;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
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

function evaluationExerciseIds(events: readonly ProjectEvent[]): string[] {
  return events.flatMap((event) =>
    String(event.type) === 'exercise_evaluation_completed' && event.refs.exerciseId
      ? [event.refs.exerciseId]
      : [],
  );
}

function evaluationViews(snapshot: ProjectSnapshot) {
  return (snapshot.exercises ?? []).flatMap((exercise) =>
    exercise.phase === 'evaluated'
      ? [{
          exerciseId: exercise.exerciseId,
          evidenceId: exercise.evidence.evidenceId,
          outcome: exercise.evidence.outcome,
        }]
      : [],
  );
}

function exercisesInSession(snapshot: ProjectSnapshot, sessionId: string): ExerciseView[] {
  return (snapshot.exercises ?? []).filter((exercise) => exercise.sessionId === sessionId);
}

function planItems(plan: ReviewPlan, projectId: string): PlanItem[] {
  return plan.projects.find((project) => project.projectId === projectId)?.items ?? [];
}

function reviewSession(plan: ReviewPlan, sessionId: string): ReviewSession {
  const session = plan.sessions.find((entry) => entry.sessionId === sessionId);
  if (!session) throw new Error(`Review session ${sessionId} is missing from the public plan.`);
  return session;
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

async function memoryOf(projectId: string): Promise<unknown> {
  // V02/FIXV02: the memory is read at an explicit position of the log; the position moves with any fact, the memory must not.
  const lastSeq = Math.max(0, ...(await allEvents(projectId)).map((event) => event.seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as Record<string, unknown>;
  delete memory.atSeq;
  return memory;
}

async function projectCommand(projectId: string, command: string, body: object): Promise<Response> {
  return authenticatedFetch(
    `${environment!.baseUrl}/api/projects/${projectId}/commands/${command}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

async function startReview(projectId: string): Promise<string> {
  const before = await client.getProject(projectId);
  const response = await projectCommand(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: (await reviewPlan()).version });
  expect(response.status).toBeLessThan(300);

  const result = await response.json() as { refs?: { sessionId?: string } };
  const sessionId = result.refs?.sessionId;
  if (!sessionId) throw new Error('start_review did not return refs.sessionId.');

  await waitForEvent(projectId, before.asOfSeq, 'review_session_started');
  await expect.poll(async () =>
    reviewSession(await reviewPlan(), sessionId).status,
  ).toBe('active');
  return sessionId;
}

/** The review row of a review session, as the snapshot shows it while that session is the project's latest. */
async function reviewOfSession(projectId: string, reviewSessionId: string): Promise<NonNullable<ProjectSnapshot['review']>> {
  const review = (await client.getProject(projectId)).review;
  if (review?.sessionId !== reviewSessionId) throw new Error(`The snapshot does not show the review of session ${reviewSessionId}.`);
  return review;
}

/** «Prossimo ripasso» after the last planned trial: the code closes the review (V03: a review closes only through this command). */
async function finishReview(projectId: string, reviewSessionId: string): Promise<void> {
  const review = await reviewOfSession(projectId, reviewSessionId);
  const response = await projectCommand(projectId, 'next_review', {
    commandId: newCommandId(),
    reviewId: review.reviewId,
    expectedVersion: review.version,
  });
  expect(response.status).toBeLessThan(300);
}

async function nextReview(projectId: string, reviewSessionId: string): Promise<ExerciseView> {
  const before = await client.getProject(projectId);
  const previousIds = new Set(exercisesInSession(before, reviewSessionId).map((exercise) => exercise.exerciseId));
  const review = await reviewOfSession(projectId, reviewSessionId);
  const response = await projectCommand(projectId, 'next_review', {
    commandId: newCommandId(),
    reviewId: review.reviewId,
    expectedVersion: review.version,
  });
  expect(response.status).toBeLessThan(300);

  await waitForEvent(projectId, before.asOfSeq, 'exercise_administered');

  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    exercise = exercisesInSession(snapshot, reviewSessionId).find((entry) =>
      !previousIds.has(entry.exerciseId) && entry.phase === 'awaiting_answer',
    );
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');

  return exercise!;
}

async function openReviewExercise(projectId: string, reviewSessionId: string): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    exercise = exercisesInSession(snapshot, reviewSessionId).find((entry) => entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function answerExercise(
  projectId: string,
  exercise: ExerciseView,
  correct: boolean,
): Promise<Extract<ExerciseView, { phase: 'evaluated' }>> {
  if (exercise.item?.type !== 'completion') throw new Error('Expected a recall completion exercise.');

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
  await expect.poll(async () =>
    (await client.getExercise(projectId, exercise.exerciseId)).phase,
  ).toBe('difficulty_pending');

  await client.closeExerciseDifficulty(projectId, {
    commandId: newCommandId(),
    exerciseId: exercise.exerciseId,
    choice: 'effortful',
  });
  await expect.poll(async () =>
    (await client.getExercise(projectId, exercise.exerciseId)).phase,
    { timeout: 60_000 },
  ).toBe('evaluated');

  const evaluated = await client.getExercise(projectId, exercise.exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('The exercise evaluation did not finish.');
  expect(evaluated.evidence.outcome).toBe(correct ? 'pass' : 'fail');
  await expect.poll(async () =>
    (await client.getProject(projectId)).conversation?.status ?? 'idle',
  ).toBe('idle');
  return evaluated;
}

async function tutorTurn(
  projectId: string,
  sessionId: string,
  text: string,
  action: 'ask' | 'explain' | 'artifact',
  script: readonly ScriptedTool[],
  options: { explainAgain?: ExplainAgainOffer; replyToEntryId?: string } = {},
): Promise<ProjectSnapshot> {
  await expect.poll(async () =>
    (await client.getProject(projectId)).conversation?.status ?? 'idle',
  ).toBe('idle');

  const before = await client.getProject(projectId);
  expect(before.focus.activationVersion).toBeGreaterThan(0);
  const priorTutorEntries = new Set(
    (before.conversation?.entries ?? [])
      .filter((entry) => entry.author === 'tutor')
      .map((entry) => entry.entryId),
  );
  tutorScript.push(...script.map((step) => ({ ...step, when: text })));

  const receipt = await client.sendTutorMessage(projectId, {
    commandId: newCommandId(),
    sessionId,
    expectedActivationVersion: before.focus.activationVersion,
    text,
    ...(options.explainAgain ? { explainAgain: options.explainAgain } : {}),
    ...(options.replyToEntryId ? { replyToEntryId: options.replyToEntryId } : {}),
  });

  await waitForEvent(projectId, before.asOfSeq, 'conversation_updated');
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    const conversation = snapshot.conversation;
    return conversation?.status === 'idle'
      && conversation.entries.some((entry) =>
        entry.author === 'tutor'
        && entry.action === action
        && !priorTutorEntries.has(entry.entryId),
      );
  }, { timeout: 60_000 }).toBe(true);

  const after = await client.getProject(projectId);
  const addedTutorEntries = (after.conversation?.entries ?? []).filter((entry) =>
    entry.author === 'tutor' && !priorTutorEntries.has(entry.entryId),
  );
  expect(addedTutorEntries.map((entry) => entry.action)).toEqual([action]);
  expect(receipt.seq).toBeGreaterThan(before.asOfSeq);
  return after;
}

async function prepareRecallItems(projectId: string, targetIds: readonly string[]): Promise<void> {
  const preparations = await Promise.all(targetIds.map((targetId) =>
    client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }),
  ));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every((preparation) =>
      snapshot.exercisePreparations?.some((entry) =>
        entry.workId === preparation.workId && entry.status === 'admitted',
      ),
    );
  }, { timeout: 120_000 }).toBe(true);
}

async function seedSuccessfulRecall(projectId: string, targetIds: readonly string[]): Promise<void> {
  for (const targetId of targetIds) {
    // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
    await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
    const exerciseId = await administeredExerciseId(client, projectId, {
      commandId: newCommandId(),
      targetId,
    });

    await expect.poll(async () =>
      (await client.getExercise(projectId, exerciseId)).phase,
    ).toBe('awaiting_answer');
    const exercise = await client.getExercise(projectId, exerciseId);
    expect((await answerExercise(projectId, exercise, true)).evidence.outcome).toBe('pass');
  }
}

async function approvedProject(topic: string, targetIds: readonly string[]): Promise<string> {
  const created = await client.createProject({
    commandId: newCommandId(),
    topic,
    goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' },
  });
  const projectId = created.projectId;

  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, {
    commandId: newCommandId(),
    expectedVersion: 0,
    performances: [{ id: performanceId, statement: 'Scrivere query' }],
  });
  await client.generateRoadmap(projectId, {
    commandId: newCommandId(),
    expectedPerformanceVersion: 1,
  });

  await expect.poll(async () =>
    (await client.getProject(projectId)).roadmap?.status,
    { timeout: 60_000 },
  ).toBe('proposed');

  const proposed = await client.getProject(projectId);
  if (proposed.roadmap?.version === undefined) throw new Error('The roadmap proposal is missing.');
  await client.approveRoadmap(projectId, {
    commandId: newCommandId(),
    expectedVersion: proposed.roadmap.version,
  });

  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  await prepareRecallItems(projectId, targetIds);
  return projectId;
}

async function projectWithDueReviews(topic: string, targetIds: readonly string[]): Promise<string> {
  const projectId = await approvedProject(topic, targetIds);
  await seedSuccessfulRecall(projectId, targetIds);
  await travel(10);

  const plan = await reviewPlan();
  const dueTargets = planItems(plan, projectId).map((item) => item.targetId);
  for (const targetId of targetIds) expect(dueTargets).toContain(targetId);
  return projectId;
}

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * 86_400_000);
  await environment!.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({
    identifier: 'v05@example.test',
    password: 'a-long-v05-password',
  });
}

describe('V05 acceptance: conversazione e aiuto non alterano il piano né valutano il learner', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(async ({ task }) => {
    cookie = '';
    generated = 0;
    tutorScript.length = 0;
    tutorToolCalls.length = 0;
    now = new Date('2026-11-17T10:00:00.000Z');

    environment = await createTestEnvironment({
      startWeb: true,
      startWorker: true,
      clock: { now: () => new Date(now) },
      // The days travelled make recalls due; they are not a return after a pause (V07), so this instance's pause is beyond them. The
      // offer before the third trial runs with the default pause instead: its sessions follow real returns (V07 review F2).
      ...(task.name.startsWith('offre il ripasso prima della terza prova') ? {} : { limits: { significantPauseHours: 24 * 3650 } }),
    });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({
      code: await createBootstrapCode(environment),
      email: 'v05@example.test',
      password: 'a-long-v05-password',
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
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')?.credentialId;
    if (!endpointCredentialId) throw new Error('Provider endpoint credential is missing.');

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
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });

  it('consente ask, explain e artifact dopo un fail senza aggiungere prove o chiudere la review con next', async () => {
    const projectId = await projectWithDueReviews('Conversazione fra le prove', TARGET_IDS);
    const sessionId = await startReview(projectId);
    const startedPlan = await reviewPlan();
    const session = reviewSession(startedPlan, sessionId);
    expect(session.targetIds).toHaveLength(2);

    const firstExercise = await openReviewExercise(projectId, sessionId);
    expect(firstExercise.targetId).toBe(session.targetIds[0]);
    expect(firstExercise.item?.level).toBe(2);
    expect((await answerExercise(projectId, firstExercise, false)).evidence.outcome).toBe('fail');
    await expect.poll(async () =>
      reviewSession(await reviewPlan(), sessionId).status,
    ).toBe('active');

    const beforeHelp = await client.getProject(projectId);
    const planBeforeHelp = await reviewPlan();
    const memoryBeforeHelp = await memoryOf(projectId);
    const evaluationsBeforeHelp = evaluationViews(beforeHelp);
    const evaluationIdsBeforeHelp = evaluationExerciseIds(await allEvents(projectId));
    const exerciseIdsBeforeHelp = (beforeHelp.exercises ?? []).map((exercise) => exercise.exerciseId);
    const snapshotLearningBeforeHelp = beforeHelp.learning;

    const explained = await tutorTurn(projectId, sessionId, 'Spiegami questo passaggio.', 'explain', [
      tutorExplain('Una LEFT JOIN mantiene anche le righe senza corrispondenza a destra.'),
    ]);
    expect(explained.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && entry.action === 'explain',
    )).toBe(true);

    const asked = await tutorTurn(projectId, sessionId, 'Ho una domanda.', 'ask', [{
      name: 'ask',
      args: {
        conceptId: 'joins',
        intent: 'Chiarire il concetto senza valutare',
        presentation: { message: 'Quale parte della join vuoi chiarire?' },
        response: { kind: 'free_text' },
      },
    }]);
    // V05 change (decisions/V05.md): the question just asked is the current turn, not an «open» one (T-contract: `open` marks a question
    // the conversation went past, answered with replyToEntryId); it is the last entry, and the next message answers it.
    const currentQuestion = asked.conversation?.entries.at(-1);
    if (!currentQuestion || currentQuestion.author !== 'tutor' || currentQuestion.action !== 'ask') throw new Error('The Tutor question is not exposed as the current question.');

    const artifact = await tutorTurn(
      projectId,
      sessionId,
      'Mostrami i passaggi.',
      'artifact',
      [{
        name: 'artifact',
        args: {
          conceptId: 'joins',
          intent: 'Ripassare i passaggi senza valutare',
          presentation: { message: 'Ecco i passaggi essenziali.' },
          artifact: {
            type: 'steps',
            steps: [{ text: 'Conserva le righe di sinistra.' }, { text: 'Aggiunge i valori corrispondenti di destra.' }],
          },
        },
      }],
    );
    const answered = artifact.conversation?.entries ?? [];
    // The next message answers the current question: it is linked to it, as the original asked with replyToEntryId (FIXV05).
    expect(answered[answered.findIndex((entry) => entry.entryId === currentQuestion.entryId) + 1])
      .toMatchObject({ author: 'learner', text: 'Mostrami i passaggi.', replyToEntryId: currentQuestion.entryId });
    expect(artifact.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && entry.action === 'artifact',
    )).toBe(true);

    const callsBeforeRejectedActions = tutorToolCalls.length;
    const rejectedExercise = await tutorTurn(
      projectId,
      sessionId,
      'Proponi un’altra prova.',
      'explain',
      [
        {
          name: 'exercise',
          args: {
            conceptId: 'joins',
            knowledgeTarget: 'outside-the-review-plan',
            intent: 'Prova fuori piano',
            presentation: { message: 'Una prova non pianificata.' },
          },
        },
        tutorExplain('Resto sul ripasso, senza aggiungere prove.'),
      ],
    );
    expect(rejectedExercise.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && entry.action === 'exercise',
    )).toBe(false);

    const rejectedNext = await tutorTurn(
      projectId,
      sessionId,
      'Puoi chiudere la review?',
      'ask',
      [
        { name: 'next', args: { reason: 'objective_met' } },
        {
          name: 'ask',
          args: {
            conceptId: 'joins',
            intent: 'Continuare la conversazione',
            presentation: { message: 'Vuoi chiarire qualcos’altro prima della prossima prova?' },
            response: { kind: 'free_text' },
          },
        },
      ],
    );
    expect(rejectedNext.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && String(entry.action) === 'next',
    )).toBe(false);
    expect(tutorToolCalls.slice(callsBeforeRejectedActions)).toContain('exercise');
    expect(tutorToolCalls.slice(callsBeforeRejectedActions)).toContain('next');

    const afterHelp = await client.getProject(projectId);
    expect((afterHelp.exercises ?? []).map((exercise) => exercise.exerciseId)).toEqual(exerciseIdsBeforeHelp);
    expect(evaluationViews(afterHelp)).toEqual(evaluationsBeforeHelp);
    expect(evaluationExerciseIds(await allEvents(projectId))).toEqual(evaluationIdsBeforeHelp);
    expect(afterHelp.learning).toEqual(snapshotLearningBeforeHelp);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeHelp);
    expect(reviewSession(await reviewPlan(), sessionId).status).toBe('active');
    expect((await reviewPlan()).version).toBe(planBeforeHelp.version);
    expect(planItems(await reviewPlan(), projectId)).toEqual(planItems(planBeforeHelp, projectId));
    expect((await allEvents(projectId)).some((event) => String(event.type) === 'review_completed')).toBe(false);

    const expectedNextTarget = reviewSession(await reviewPlan(), sessionId).targetIds[1];
    if (!expectedNextTarget) throw new Error('The review plan has no second target.');
    const nextExercise = await nextReview(projectId, sessionId);
    expect(nextExercise).toMatchObject({
      targetId: expectedNextTarget,
      phase: 'awaiting_answer',
      item: { level: 2 },
    });

    const afterNext = await client.getProject(projectId);
    expect(exercisesInSession(afterNext, sessionId)).toHaveLength(2);
    expect(reviewSession(await reviewPlan(), sessionId).status).toBe('active');
    expect((await allEvents(projectId)).some((event) => String(event.type) === 'review_completed')).toBe(false);
  }, 600_000);

  it('offre il ripasso prima della terza prova e la scelta di explain non crea evidenza né altera il piano', async () => {
    const projectId = await projectWithDueReviews('Offerta prima della terza prova', ['t1']);

    const firstSessionId = await startReview(projectId);
    const firstExercise = await openReviewExercise(projectId, firstSessionId);
    expect(firstExercise.targetId).toBe('t1');
    expect(reviewSession(await reviewPlan(), firstSessionId).explainAgain ?? null).toBeNull();
    expect((await answerExercise(projectId, firstExercise, false)).evidence.outcome).toBe('fail');
    await finishReview(projectId, firstSessionId);
    await expect.poll(async () =>
      reviewSession(await reviewPlan(), firstSessionId).status,
    ).toBe('completed');

    await travel(10);
    const secondSessionId = await startReview(projectId);
    const secondExercise = await openReviewExercise(projectId, secondSessionId);
    expect(secondExercise.targetId).toBe('t1');
    expect(reviewSession(await reviewPlan(), secondSessionId).explainAgain ?? null).toBeNull();
    expect((await answerExercise(projectId, secondExercise, false)).evidence.outcome).toBe('fail');
    await finishReview(projectId, secondSessionId);
    await expect.poll(async () =>
      reviewSession(await reviewPlan(), secondSessionId).status,
    ).toBe('completed');

    await travel(10);
    const beforeOffer = await client.getProject(projectId);
    const planBeforeOffer = await reviewPlan();
    // V07: ten days after the last answer, the plan the offer is made against is a real return's.
    expect((planBeforeOffer as { reentry?: unknown }).reentry).toBeTruthy();
    const evaluationsBeforeOffer = evaluationViews(beforeOffer);
    const evaluationIdsBeforeOffer = evaluationExerciseIds(await allEvents(projectId));
    const memoryBeforeOffer = await memoryOf(projectId);
    const thirdSessionId = await startReview(projectId);

    await expect.poll(async () =>
      reviewSession(await reviewPlan(), thirdSessionId).explainAgain ?? null,
    ).toMatchObject({
      label: 'Spiegami di nuovo questo',
      targetId: 't1',
      targetRevision: '1',
      level: 2,
    });

    const offeredPlan = await reviewPlan();
    const offeredSession = reviewSession(offeredPlan, thirdSessionId);
    const offer = offeredSession.explainAgain;
    if (!offer) throw new Error('The third review trial has no explain-again offer.');

    const offeredSnapshot = await client.getProject(projectId);
    expect(exercisesInSession(offeredSnapshot, thirdSessionId)).toEqual([]);
    expect((offeredSnapshot.exercises ?? []).map((exercise) => exercise.exerciseId))
      .toEqual((beforeOffer.exercises ?? []).map((exercise) => exercise.exerciseId));
    expect(evaluationViews(offeredSnapshot)).toEqual(evaluationsBeforeOffer);
    expect(evaluationExerciseIds(await allEvents(projectId))).toEqual(evaluationIdsBeforeOffer);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);
    expect(offeredSession.status).toBe('active');
    expect(offeredSession.targetIds).toEqual(['t1']);
    expect(offeredPlan.version).toBe(planBeforeOffer.version);
    expect(planItems(offeredPlan, projectId)).toEqual(planItems(planBeforeOffer, projectId));

    const beforeChoice = await client.getProject(projectId);
    const tutorActionsBeforeChoice = tutorToolCalls.length;
    const explained = await tutorTurn(
      projectId,
      thirdSessionId,
      'Spiegami di nuovo questo.',
      'explain',
      [tutorExplain('Una LEFT JOIN mantiene le righe di sinistra anche senza corrispondenza. Ecco il target ripassato.')],
      { explainAgain: offer },
    );

    expect(explained.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && entry.action === 'explain',
    )).toBe(true);
    expect(tutorToolCalls.slice(tutorActionsBeforeChoice)).toEqual(['explain']);

    const afterChoice = await client.getProject(projectId);
    expect(exercisesInSession(afterChoice, thirdSessionId)).toEqual([]);
    expect((afterChoice.exercises ?? []).map((exercise) => exercise.exerciseId))
      .toEqual((beforeChoice.exercises ?? []).map((exercise) => exercise.exerciseId));
    expect(evaluationViews(afterChoice)).toEqual(evaluationsBeforeOffer);
    expect(evaluationExerciseIds(await allEvents(projectId))).toEqual(evaluationIdsBeforeOffer);
    expect(afterChoice.learning).toEqual(beforeChoice.learning);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);
    expect(reviewSession(await reviewPlan(), thirdSessionId).status).toBe('active');
    expect((await reviewPlan()).version).toBe(planBeforeOffer.version);
    expect(planItems(await reviewPlan(), projectId)).toEqual(planItems(planBeforeOffer, projectId));

    const thirdExercise = await nextReview(projectId, thirdSessionId);
    expect(thirdExercise).toMatchObject({
      targetId: 't1',
      targetRevision: '1',
      phase: 'awaiting_answer',
      item: { level: 2 },
    });

    const thirdResult = await answerExercise(projectId, thirdExercise, false);
    expect(thirdResult.evidence.outcome).toBe('fail');
    expect(evaluationExerciseIds(await allEvents(projectId))).toContain(thirdExercise.exerciseId);
  }, 900_000);
});

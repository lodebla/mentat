// V09 review: a broken evaluation outside a return keeps its target planned; a return's broken sample comes back after the next day;
// a stop between the graded sample and its fact is completed by the next read of the plan. API, real worker, injected clock.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Roadmap = { concepts: { id: string; title: string; prerequisiteIds: string[] }[]; targets: { id: string; conceptId: string }[] };
type PlanItem = { targetId: string; conceptId: string; reason: string; estimatedDurationSeconds: number };
type ReviewPlan = {
  version: number; planDay: string; calculatedAt: string; budgetSeconds: number; timeZone: string; totalEstimatedSeconds: number;
  projects: { projectId: string; reviewId: string; status: string; items: PlanItem[] }[];
  sessions: { sessionId: string; projectId: string; targetIds: string[] }[];
  reentry: { eventId: string } | null;
};
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; targetRevision: string; memory: { status: string; dueAt?: string | null } };
type Distribution = { eventId: string; reentryEventId: string; horizonDays: number; days: { planDay: string; targetIds: string[]; estimatedSeconds: number }[]; deferredTargetIds: string[] };
type Answer = 'right' | 'wrong' | 'half';

const EMAIL = 'v09@example.test';
const PASSWORD = 'a-long-v09-password';
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const ITEM_SECONDS = 45;
const performanceId = crypto.randomUUID();

// Ordinary order f1, o1, p1, r1: the Reviewer-graded sample comes last.
const ROADMAP_OUTCOMES: Roadmap = {
  concepts: [
    { id: 'fails', title: 'Fallimenti', prerequisiteIds: [] }, { id: 'others', title: 'Altro', prerequisiteIds: [] },
    { id: 'partials', title: 'Parziali', prerequisiteIds: [] }, { id: 'reviewed', title: 'Revisionati', prerequisiteIds: [] },
  ],
  targets: [
    { id: 'f1', conceptId: 'fails' }, { id: 'f2', conceptId: 'fails' }, { id: 'o1', conceptId: 'others' },
    { id: 'p1', conceptId: 'partials' }, { id: 'p2', conceptId: 'partials' }, { id: 'r1', conceptId: 'reviewed' }, { id: 'r2', conceptId: 'reviewed' },
  ],
};

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let roadmap: Roadmap = ROADMAP_OUTCOMES;
let database: DatabaseConnection | undefined;
let reviewerFails = false;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

/** p* targets get two spaces (one right answer is a `partial`), r* targets an open answer graded by the Reviewer, the others one space. */
function itemFor(itemId: string, targetId: string, targetRevision: string): object {
  const common = { itemId, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, estimatedDurationSeconds: ITEM_SECONDS, version: 1, status: 'draft' };
  if (targetId.startsWith('r')) return {
    ...common, type: 'open_short', prompt: `Perché un ordine ha un solo cliente? (${itemId})`, referenceAnswer: 'La chiave del cliente.',
    evaluation: { criteria: [{ id: 'c1', text: 'Parla della chiave del cliente', measurement: 'recall' }, { id: 'c2', text: 'Dice che il cliente è uno solo', measurement: 'recall' }] },
  };
  if (targetId.startsWith('p')) return {
    ...common, type: 'completion', prompt: `Quale join conserva le righe di sinistra, e quale quelle di destra? (${itemId})`, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }, { id: 's2', acceptedAnswers: ['RIGHT JOIN'], measurement: 'recall' }],
  };
  return {
    ...common, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${itemId})`, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
  };
}

function stream(response: import('node:http').ServerResponse, model: string, name: string, output: unknown): void {
  response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
  response.write(`data: ${JSON.stringify({
    id: 'controlled', object: 'chat.completion.chunk', created: 1, model,
    choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
  })}\n\n`);
  response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
  response.end('data: [DONE]\n\n');
}

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const name = input.tools[0]!.function.name;
    if (input.model === 'roadmap') {
      stream(response, input.model, name, {
        version: '1',
        concepts: roadmap.concepts.map((concept) => ({ ...concept, estimatedMinutes: 30 })),
        targets: roadmap.targets.map(({ id, conceptId }) => ({ id, conceptId, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: roadmap.concepts.map(({ id }) => id) }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      stream(response, input.model, 'submit_exercise_draft', { item: itemFor(preparation.itemId ?? `v09-item-${++generated}`, preparation.targetId ?? 'z1', preparation.targetRevision ?? '1') });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'reviewer' && reviewerFails) {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'provider failed' } }));
    } else if (input.model === 'reviewer') {
      stream(response, input.model, name, { criteria: [{ id: 'c1', met: true, quote: 'chiave del cliente' }, { id: 'c2', met: true, quote: 'una sola' }], misconceptions: [], flags: [] });
    } else if (input.model === 'tutor') {
      stream(response, input.model, name, { conceptId: 'basics', intent: 'Commentare la prova', presentation: { message: 'Vediamo il prossimo ripasso.' } });
    } else {
      response.writeHead(500).end();
    }
  });
});

async function start(options: Partial<TestEnvironmentOptions> = {}): Promise<void> {
  cookie = '';
  generated = 0;
  reviewerFails = false;
  nowMs = START;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, ...options });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}

/** Moves the injected clock: the processes restart and read it again; a login is an access, never study. */
async function travel(days: number): Promise<void> {
  nowMs = environment!.clock.now().getTime() + days * DAY;
  await environment!.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

const planTargets = (plan: ReviewPlan, projectId: string) => (plan.projects.find((project) => project.projectId === projectId)?.items ?? []).map(({ targetId }) => targetId);

async function historyOf(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    before = page.nextBefore;
  }
}

const distributions = (events: readonly HistoryEvent[]) => events.filter(({ type }) => type === 'review_reentry_distributed').map(({ data }) => data as unknown as Distribution);

async function memoryOf(projectId: string): Promise<{ memory: MemoryEntry[] }> {
  const lastSeq = Math.max(0, ...(await historyOf(projectId)).map(({ seq }) => seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as { memory: MemoryEntry[]; atSeq?: number };
  delete memory.atSeq;
  return memory;
}
const entryOf = (memory: { memory: MemoryEntry[] }, targetId: string) => memory.memory.find((entry) => entry.targetId === targetId);

async function approvedProject(topic: string, structure: Roadmap): Promise<string> {
  roadmap = structure;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  // A second ready item per target: a review does not reuse the item a target was learned with.
  const preparations: AcceptedReceipt[] = [];
  for (const { id } of structure.targets) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: id, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 120_000 }).toBe(true);
  return projectId;
}

function responseFor(targetId: string, answer: Answer) {
  if (targetId.startsWith('r')) return { type: 'open_short', text: 'Ogni ordine ha una sola chiave del cliente.' } as const;
  const first = answer === 'wrong' ? 'INNER JOIN' : 'LEFT JOIN';
  const answers = [{ spaceId: 's1', value: first }];
  if (targetId.startsWith('p')) answers.push({ spaceId: 's2', value: answer === 'right' ? 'RIGHT JOIN' : 'FULL JOIN' });
  return { type: 'completion', answers } as const;
}

/** Answers, closes the self-assessment and waits for the given phase. */
async function answerExercise(projectId: string, exercise: ExerciseView, answer: Answer, phase: 'evaluated' | 'error' = 'evaluated'): Promise<ExerciseView> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: responseFor(exercise.targetId, answer) } });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe(phase);
  return client.getExercise(projectId, exercise.exerciseId);
}

async function passTarget(projectId: string, targetId: string): Promise<void> {
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
  const exerciseId = receipt.refs.exerciseId!;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  const evaluated = await answerExercise(projectId, await client.getExercise(projectId, exerciseId), 'right');
  expect(evaluated).toMatchObject({ evidence: { outcome: 'pass' } });
}

async function openSessionExercise(projectId: string, sessionId: string, known: readonly string[]): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = ((await client.getProject(projectId)).exercises ?? [])
      .find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer' && !known.includes(entry.exerciseId));
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function nextTrial(projectId: string): Promise<void> {
  const review = (await client.getProject(projectId)).review!;
  await client.nextReview(projectId, { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version });
}

describe('V09 review: broken evaluations, and a stop before the distribution fact', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  afterEach(async () => {
    await database?.pool.end();
    database = undefined;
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

  it('a broken evaluation outside a return never takes its target out of the plan: unchanged from before V09', async () => {
    // No return here: the pause is beyond what these ten days measure.
    await start({ limits: { significantPauseHours: 24 * 3650 } });
    const projectId = await approvedProject('Errori fuori dal rientro', ROADMAP_OUTCOMES);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    for (const { id } of ROADMAP_OUTCOMES.targets) await passTarget(projectId, id);

    // A study exercise on r1 whose Reviewer breaks; the learner never asks again.
    reviewerFails = true;
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'r1', level: 2 });
    await expect.poll(async () => (await client.getExercise(projectId, receipt.refs.exerciseId!)).phase).toBe('awaiting_answer');
    await answerExercise(projectId, await client.getExercise(projectId, receipt.refs.exerciseId!), 'right', 'error');
    reviewerFails = false;
    const memory = await memoryOf(projectId);

    await travel(10);
    const plan = await reviewPlan();
    expect(plan.reentry).toBeNull();
    expect(planTargets(plan, projectId)).toContain('r1');
    expect(entryOf(await memoryOf(projectId), 'r1')).toEqual(entryOf(memory, 'r1'));
  }, 900_000);

  it('a return’s broken sample stays out of the next day’s plan and is due again after it; a stop before the fact is completed by the next read', async () => {
    await start();
    database = createDatabase(environment!.databaseUrl);
    const projectId = await approvedProject('Campione in errore', ROADMAP_OUTCOMES);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    for (const { id } of ROADMAP_OUTCOMES.targets) await passTarget(projectId, id);

    await travel(10);
    const plan = await reviewPlan();
    expect(planTargets(plan, projectId)).toEqual(['f1', 'o1', 'p1', 'r1']);
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const seen: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const exercise = await openSessionExercise(projectId, sessionId, seen);
      seen.push(exercise.exerciseId);
      reviewerFails = exercise.targetId === 'r1';
      await answerExercise(projectId, exercise, 'right', reviewerFails ? 'error' : 'evaluated');
      if (index < 3) await nextTrial(projectId);
    }
    reviewerFails = false;
    await expect.poll(async () => distributions(await historyOf(projectId)).at(-1)?.days.flatMap(({ targetIds }) => targetIds).sort() ?? [], { timeout: 60_000 })
      .toEqual(['f2', 'p2']);
    const distribution = distributions(await historyOf(projectId)).at(-1)!;

    // A stop after the evaluation's commit and before its fact: the distribution is stored with the grade, the next read publishes it.
    await database.pool.query("DELETE FROM project_events WHERE project_id = $1 AND event_type = 'review_reentry_distributed'", [projectId]);
    await database.pool.query('UPDATE review_reentry_distributions SET facts_published_at = NULL');
    expect(distributions(await historyOf(projectId))).toEqual([]);
    await reviewPlan();
    expect(distributions(await historyOf(projectId)).at(-1)).toEqual(distribution);

    // r1 keeps its recoverable answer through the next day, then is due again like any target.
    await travel(1);
    expect(planTargets(await reviewPlan(), projectId)).not.toContain('r1');
    await travel(1);
    expect(planTargets(await reviewPlan(), projectId)).toContain('r1');
  }, 900_000);
});

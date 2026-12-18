// V09: acceptance via API pubbliche con Postgres e worker reali, provider controllato e orologio iniettato.
// Reali (V07, già in integration/mvp): `GET /api/review-plan` con `reentry`, `planDay`, `calculatedAt`, `budgetSeconds`, `timeZone`;
// fatti `review_reentry_recorded` e `review_plan_versioned` (`trigger`, `reentryEventId`, `items[].reason`); `GET /api/projects/:id/memory?atSeq=`;
// `start_review`, `next_review`, `retry_exercise_evaluation`; soglia `significantPauseHours`.
// API esercitate:
// - limite `reentryHorizonDays` (config/limits.json, valore iniziale 7): orizzonte iniziale della distribuzione;
// - fatto `review_reentry_distributed` sul log del progetto di riferimento, pubblicato quando l'esito del campione orienta il piano:
//   { eventId, reentryEventId, horizonDays, days: { planDay, targetIds: string[], estimatedSeconds }[], deferredTargetIds: string[] };
//   se più esiti arrivano, vale l'ultimo fatto (i precedenti restano nello storico);
// - le versioni dei giorni dentro l'orizzonte hanno `trigger: 'reentry_distribution'` e `reentryEventId`;
// - un item `completion` con due spazi e uno solo corretto è valutato `partial` dal punteggio deterministico.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment, type TestEnvironmentOptions } from '../packages/testing/src/index';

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
type LearningView = { concessions: unknown; projections: { targets: { targetId: string; progress: string; needsVerification: boolean }[] } };

const EMAIL = 'v09@example.test';
const PASSWORD = 'a-long-v09-password';
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const ITEM_SECONDS = 45;
const performanceId = crypto.randomUUID();

// Five targets of one concept, plus a concept of its own: two samples, four residual reviews of «basics».
const ROADMAP_RESIDUALS: Roadmap = {
  concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] }, { id: 'indexes', title: 'Indici', prerequisiteIds: [] }],
  targets: [
    { id: 'z1', conceptId: 'basics' }, { id: 'z2', conceptId: 'basics' }, { id: 'z3', conceptId: 'basics' },
    { id: 'z4', conceptId: 'basics' }, { id: 'z5', conceptId: 'basics' }, { id: 'a1', conceptId: 'indexes' },
  ],
};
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
let roadmap: Roadmap = ROADMAP_RESIDUALS;
let database: DatabaseConnection | undefined;
/** Items whose Reviewer request fails: matched by the item id the prompt carries, so no other request is touched. */
const brokenItems = new Set<string>();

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
    } else if (input.model === 'reviewer' && [...brokenItems].some((itemId) => body.includes(`(${itemId})`))) {
      response.writeHead(500, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'provider failed' } }));
    } else if (input.model === 'reviewer' && body.includes('Parlo del tempo atmosferico')) {
      stream(response, input.model, name, { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: ['off_topic'] });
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
  brokenItems.clear();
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

const planVersions = (events: readonly HistoryEvent[]) => events.filter(({ type }) => type === 'review_plan_versioned');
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
const learningOf = async (projectId: string) => (await client.getProject(projectId)).learning as unknown as LearningView;
/** A target's mastery, recall needs and progress; `calculatedAt` only says when the projection was last computed (any evaluation of the project). */
const targetLearning = (learning: LearningView, targetId: string) => {
  const target = learning.projections.targets.find((entry) => entry.targetId === targetId);
  return target && { ...target, calculatedAt: undefined };
};

async function approvedProject(topic: string, structure: Roadmap): Promise<string> {
  roadmap = structure;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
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
  if (targetId.startsWith('r')) return { type: 'open_short', text: answer === 'wrong' ? 'Parlo del tempo atmosferico.' : 'Ogni ordine ha una sola chiave del cliente.' } as const;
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
  // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: new Date(nowMs) });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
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

describe('V09 acceptance: dopo il campione le review residue si distribuiscono nell’orizzonte, senza crediti né scadenze spostate', () => {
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

  it('un richiamo assistito e una risposta fuori tema non verificano il nodo e non spostano i ripassi residui', async () => {
    await start();
    const projectId = await approvedProject('Due richiami non misurati', {
      concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] }, { id: 'orders', title: 'Ordini', prerequisiteIds: [] }],
      targets: [{ id: 'a1', conceptId: 'basics' }, { id: 'a2', conceptId: 'basics' }, { id: 'r1', conceptId: 'orders' }, { id: 'r2', conceptId: 'orders' }],
    });
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    for (const { id } of roadmap.targets) await passTarget(projectId, id);
    await travel(10);
    const plan = await reviewPlan();
    expect(planTargets(plan, projectId)).toEqual(['a1', 'r1']);
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const assisted = await openSessionExercise(projectId, sessionId, []);
    await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId: assisted.exerciseId, question: 'Cosa significa conserva?', draft: '' });
    await expect.poll(async () => (await client.getExercise(projectId, assisted.exerciseId)).clarifications?.[0]?.status, { timeout: 60_000 }).toBe('explained');
    expect(await answerExercise(projectId, assisted, 'right')).toMatchObject({ evidence: { outcome: 'pass', afterClarification: true } });
    await nextTrial(projectId);
    const offTopic = await openSessionExercise(projectId, sessionId, [assisted.exerciseId]);
    expect(await answerExercise(projectId, offTopic, 'wrong')).toMatchObject({ evidence: { recallOutcome: 'not_measured' } });
    await nextTrial(projectId);
    expect((await client.getProject(projectId)).review!.items.map(({ state }) => state)).toEqual(['not_measured', 'not_measured']);
    await reviewPlan();
    expect(distributions(await historyOf(projectId))).toEqual([]);
  }, 900_000);

  it('una valutazione concorrente può riferirsi al progetto e un esito tardivo non misurato lascia intatte le date dei residui', async () => {
    await start({ limits: { significantPauseHours: 72 } });
    const projectId = await approvedProject('Due risposte a distanza', {
      concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] }, { id: 'orders', title: 'Ordini', prerequisiteIds: [] }],
      targets: [{ id: 'a1', conceptId: 'basics' }, { id: 'a2', conceptId: 'basics' }, { id: 'r1', conceptId: 'orders' }],
    });
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    for (const { id } of roadmap.targets) await passTarget(projectId, id);
    await travel(10);
    const plan = await reviewPlan();
    expect(planTargets(plan, projectId)).toEqual(['a1', 'r1']);
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const first = await openSessionExercise(projectId, sessionId, []);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: first.exerciseId,
      answer: { kind: 'answer', response: responseFor(first.targetId, 'right') } });

    // Hold the plan as another grading transaction would. It must still be able to place a residual of this project.
    database = createDatabase(environment!.databaseUrl);
    const other = await database.pool.connect();
    try {
      await other.query('BEGIN');
      const { pid } = (await other.query<{ pid: number }>(
        `SELECT pg_backend_pid() AS pid, pg_advisory_xact_lock(hashtextextended('review-plan:' || account_id::text, 0)) FROM projects WHERE id = $1`, [projectId])).rows[0]!;
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: first.exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await database!.pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))', [pid])).rowCount,
      { timeout: 60_000 }).toBeGreaterThan(0);
      await other.query('SELECT 1 FROM projects WHERE id = $1 FOR KEY SHARE NOWAIT', [projectId]);
    } finally { await other.query('ROLLBACK'); other.release(); }
    await expect.poll(async () => (await client.getExercise(projectId, first.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await nextTrial(projectId);
    const last = await openSessionExercise(projectId, sessionId, [first.exerciseId]);
    brokenItems.add(last.item!.itemId);
    await answerExercise(projectId, last, 'wrong', 'error');
    await reviewPlan();
    const before = distributions(await historyOf(projectId));
    expect(before.at(-1)?.days.flatMap(({ targetIds }) => targetIds)).toEqual(['a2']);

    await travel(2);
    brokenItems.clear();
    await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId: last.exerciseId });
    await expect.poll(async () => (await client.getExercise(projectId, last.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(await client.getExercise(projectId, last.exerciseId)).toMatchObject({ evidence: { recallOutcome: 'not_measured' } });
    await reviewPlan();
    expect(distributions(await historyOf(projectId))).toEqual(before);
  }, 900_000);

  it('un pass campionato vale solo per il suo target; i residui riempiono l’orizzonte configurato entro il budget e l’eccesso resta in coda', async () => {
    // A one-day horizon and two items per day: two residuals fit, two stay in the queue.
    await start({ limits: { reentryHorizonDays: 1 } });
    const projectId = await approvedProject('Basi SQL', ROADMAP_RESIDUALS);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    for (const { id } of ROADMAP_RESIDUALS.targets) await passTarget(projectId, id);

    await travel(10);
    const plan = await reviewPlan();
    expect(plan.reentry).not.toBeNull();
    expect([...planTargets(plan, projectId)].sort()).toEqual(['a1', 'z1']);
    const memoryBefore = await memoryOf(projectId);
    const learningBefore = await learningOf(projectId);

    // The two samples, both passed.
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const first = await openSessionExercise(projectId, sessionId, []);
    await answerExercise(projectId, first, 'right');
    await nextTrial(projectId);
    const second = await openSessionExercise(projectId, sessionId, [first.exerciseId]);
    await answerExercise(projectId, second, 'right');
    expect([first.targetId, second.targetId].sort()).toEqual(['a1', 'z1']);

    // `Good` only on the sampled targets: the others keep memory, due date, mastery and reconfirmation needs.
    const memoryAfter = await memoryOf(projectId);
    expect(entryOf(memoryAfter, 'z1')).not.toEqual(entryOf(memoryBefore, 'z1'));
    const learningAfter = await learningOf(projectId);
    for (const targetId of ['z2', 'z3', 'z4', 'z5']) {
      expect(entryOf(memoryAfter, targetId)).toEqual(entryOf(memoryBefore, targetId));
      expect(targetLearning(learningAfter, targetId)).toEqual(targetLearning(learningBefore, targetId));
    }

    // The residual reviews of «basics» are distributed in the configured horizon; the excess is deferred.
    await expect.poll(async () => distributions(await historyOf(projectId)).length, { timeout: 60_000 }).toBeGreaterThan(0);
    const distribution = distributions(await historyOf(projectId)).at(-1)!;
    expect(distribution).toMatchObject({ reentryEventId: plan.reentry!.eventId, horizonDays: 1 });
    expect(distribution.days).toHaveLength(1);
    expect(distribution.days[0]!.targetIds).toEqual(['z2', 'z3']);
    expect(distribution.days[0]!.estimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);
    expect(distribution.deferredTargetIds).toEqual(['z4', 'z5']);
    const reentryDayFacts = JSON.stringify(planVersions(await historyOf(projectId)));

    // The next day offers exactly the distributed reviews, within the single budget, and the planner moved no FSRS date.
    await travel(1);
    const dayOne = await reviewPlan();
    expect(dayOne.planDay).toBe(distribution.days[0]!.planDay);
    expect(planTargets(dayOne, projectId)).toEqual(['z2', 'z3']);
    expect(dayOne.totalEstimatedSeconds).toBeLessThanOrEqual(dayOne.budgetSeconds);
    expect(await memoryOf(projectId)).toEqual(memoryAfter);
    const dayOneVersion = planVersions(await historyOf(projectId)).at(-1)!;
    expect(dayOneVersion.data).toMatchObject({ planDay: dayOne.planDay, trigger: 'reentry_distribution', reentryEventId: plan.reentry!.eventId });

    // Beyond the horizon the excess is still only in the queue: no outcome, no overloaded last day, no memory change.
    await travel(1);
    const dayTwo = await reviewPlan();
    expect(dayTwo.totalEstimatedSeconds).toBeLessThanOrEqual(dayTwo.budgetSeconds);
    expect(planTargets(dayTwo, projectId).length).toBeLessThanOrEqual(2);
    expect(await memoryOf(projectId)).toEqual(memoryAfter);
    const history = await historyOf(projectId);
    const graded = history.filter(({ type }) => type === 'exercise_evaluation_completed').map(({ data }) => data.targetId);
    for (const targetId of ['z4', 'z5']) expect(graded.filter((gradedTargetId) => gradedTargetId === targetId)).toHaveLength(1);

    // Every version keeps time, budget, zone, targets and reason; past days stay readable as they were.
    for (const { data } of planVersions(history)) {
      expect(data).toMatchObject({ calculatedAt: expect.any(String), budgetSeconds: expect.any(Number), timeZone: expect.any(String), planDay: expect.any(String), trigger: expect.any(String) });
      for (const item of data.items as PlanItem[]) expect(item).toMatchObject({ targetId: expect.any(String), reason: expect.stringMatching(/^(due|needs_verification)$/) });
    }
    expect(JSON.stringify(planVersions(history).filter(({ data }) => data.planDay === plan.planDay))).toBe(
      JSON.stringify(JSON.parse(reentryDayFacts).filter((event: HistoryEvent) => event.data.planDay === plan.planDay)),
    );
    // The day-one proposal was never started and stays in its own day's plan.
    expect(planVersions(history).filter(({ data }) => data.planDay === dayOne.planDay).at(-1)!.data.items).toEqual(dayOneVersion.data.items);
    expect(history.filter(({ type }) => type === 'review_session_started').map(({ data }) => data.sessionId)).toContain(sessionId);
  }, 900_000);

  it('fail e partial danno Again solo al target, il concetto resta prioritario senza ripetere la prova; un guasto del Reviewer si recupera sulla stessa somministrazione; un arresto prima del fatto di distribuzione è completato dalla lettura seguente', async () => {
    await start();
    const projectId = await approvedProject('Esiti campionati', ROADMAP_OUTCOMES);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 3 });
    for (const { id } of ROADMAP_OUTCOMES.targets) await passTarget(projectId, id);

    await travel(10);
    const plan = await reviewPlan();
    expect(planTargets(plan, projectId)).toEqual(['f1', 'o1', 'p1', 'r1']);
    const memoryBefore = await memoryOf(projectId);
    const learningBefore = await learningOf(projectId);

    // f1 fails, o1 passes, p1 is partial, the Reviewer breaks on r1.
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const answers: Record<string, Answer> = { f1: 'wrong', o1: 'right', p1: 'half', r1: 'right' };
    const seen: ExerciseView[] = [];
    for (let index = 0; index < 4; index += 1) {
      const exercise = await openSessionExercise(projectId, sessionId, seen.map(({ exerciseId }) => exerciseId));
      seen.push(exercise);
      if (exercise.targetId === 'r1') brokenItems.add(exercise.item!.itemId);
      const graded = await answerExercise(projectId, exercise, answers[exercise.targetId]!, exercise.targetId === 'r1' ? 'error' : 'evaluated');
      if (exercise.targetId === 'p1') expect(graded).toMatchObject({ evidence: { outcome: 'partial' } });
      if (exercise.targetId === 'f1') expect(graded).toMatchObject({ evidence: { outcome: 'fail' } });
      if (index < 3) await nextTrial(projectId);
    }

    // A stop after the evaluation's commit and before its fact: the distribution is stored with the grade, the next read publishes it.
    await expect.poll(async () => distributions(await historyOf(projectId)).at(-1)?.days.flatMap(({ targetIds }) => targetIds).sort() ?? [], { timeout: 60_000 })
      .toEqual(['f2', 'p2']);
    const stored = distributions(await historyOf(projectId)).at(-1)!;
    database = createDatabase(environment!.databaseUrl);
    await database.pool.query("DELETE FROM project_events WHERE project_id = $1 AND event_type = 'review_reentry_distributed'", [projectId]);
    await database.pool.query('UPDATE review_reentry_distributions SET facts_published_at = NULL');
    expect(distributions(await historyOf(projectId))).toEqual([]);
    await reviewPlan();
    expect(distributions(await historyOf(projectId)).at(-1)).toEqual(stored);
    // The same exercise is never repeated in the return session.
    expect(seen.map(({ targetId }) => targetId)).toEqual(['f1', 'o1', 'p1', 'r1']);
    expect(new Set(seen.map(({ item }) => item!.itemId)).size).toBe(4);
    const sessionExercises = ((await client.getProject(projectId)).exercises ?? []).filter((entry) => entry.sessionId === sessionId);
    expect(sessionExercises.filter(({ targetId }) => targetId === 'f1')).toHaveLength(1);

    // `Again` only on the verified targets: earlier than the `Good` of o1; the other targets and the broken r1 keep everything.
    const memoryAfter = await memoryOf(projectId);
    for (const targetId of ['f1', 'p1', 'o1']) expect(entryOf(memoryAfter, targetId)).not.toEqual(entryOf(memoryBefore, targetId));
    for (const targetId of ['f1', 'p1']) expect(Date.parse(entryOf(memoryAfter, targetId)!.memory.dueAt!)).toBeLessThan(Date.parse(entryOf(memoryAfter, 'o1')!.memory.dueAt!));
    for (const targetId of ['f2', 'p2', 'r1', 'r2']) expect(entryOf(memoryAfter, targetId)).toEqual(entryOf(memoryBefore, targetId));

    // A `partial` stays a `partial`: no L3, no recall, no concession given to any target.
    const learningAfter = await learningOf(projectId);
    expect(learningAfter.concessions).toEqual(learningBefore.concessions);
    for (const targetId of ['f2', 'p2', 'r2']) expect(targetLearning(learningAfter, targetId)).toEqual(targetLearning(learningBefore, targetId));

    // The Reviewer failure is no outcome: the answer is kept and recoverable, the target is not reassigned.
    const broken = seen.find(({ targetId }) => targetId === 'r1')!;
    expect(await client.getExercise(projectId, broken.exerciseId)).toMatchObject({ exerciseId: broken.exerciseId, phase: 'error' });
    expect((await historyOf(projectId)).filter(({ type, data }) => type === 'exercise_evaluation_completed' && JSON.stringify(data).includes(broken.exerciseId))).toEqual([]);

    // Next session: the failed and partial concepts come first; the pending r1 is not proposed again.
    // Leave room for every due item, so absence tests the exclusion rather than the budget cut.
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    await travel(1);
    const next = await reviewPlan();
    const nextItems = next.projects.find((project) => project.projectId === projectId)?.items ?? [];
    expect(nextItems.length).toBeGreaterThanOrEqual(2);
    expect(nextItems.slice(0, 2).map(({ conceptId }) => conceptId).sort()).toEqual(['fails', 'partials']);
    expect(nextItems.map(({ targetId }) => targetId)).not.toContain('r1');
    expect(next.totalEstimatedSeconds).toBeLessThanOrEqual(next.budgetSeconds);
    expect(await memoryOf(projectId)).toEqual(memoryAfter);

    // Still broken, r1 is due again the day after, like any target.
    await travel(1);
    expect(planTargets(await reviewPlan(), projectId)).toContain('r1');
    expect(await memoryOf(projectId)).toEqual(memoryAfter);

    // The late grade updates the original administration and nothing else.
    brokenItems.clear();
    await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId: broken.exerciseId });
    await expect.poll(async () => (await client.getExercise(projectId, broken.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    expect(await client.getExercise(projectId, broken.exerciseId)).toMatchObject({ exerciseId: broken.exerciseId, sessionId, evidence: { outcome: 'pass' } });
    expect(((await client.getProject(projectId)).exercises ?? []).filter(({ targetId }) => targetId === 'r1').map(({ exerciseId }) => exerciseId))
      .toEqual(expect.arrayContaining([broken.exerciseId]));
    expect(((await client.getProject(projectId)).exercises ?? []).filter(({ targetId, sessionId: owner }) => targetId === 'r1' && owner === sessionId)).toHaveLength(1);
    const memoryLate = await memoryOf(projectId);
    expect(entryOf(memoryLate, 'r1')).not.toEqual(entryOf(memoryAfter, 'r1'));
    expect(entryOf(memoryLate, 'r2')).toEqual(entryOf(memoryAfter, 'r2'));

    // The residuals of the sampled concepts were distributed in the default horizon, with room for all of them.
    const distribution = distributions(await historyOf(projectId)).at(-1)!;
    expect(distribution).toMatchObject({ reentryEventId: plan.reentry!.eventId, horizonDays: 7, deferredTargetIds: [] });
    expect(distribution.days.flatMap(({ targetIds }) => targetIds).sort()).toEqual(['f2', 'p2', 'r2']);
    for (const day of distribution.days) expect(day.estimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);
  }, 900_000);
});

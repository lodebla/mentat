// File: tests/I18-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di I18, solo dal ticket e dalla spec Iterazione; l'implementer può adattarlo
// annotando le modifiche in decisions/I18.md, senza indebolirlo.
//
// Reali (integration/mvp): GET /api/projects/:id/progress-reading?from=&to= (I03: `measures`, `observedRecall`, `retention`, `fsrs`);
// GET /api/review-plan, `review_plan_versioned` (piano storico per giorno), `set_review_duration`, rientro V07 e distribuzione V09;
// «Oggi» e la lettura personale nella pagina iniziale (region 'Lettura personale per <tema>', lista 'Misure').
// API ipotizzate (adattare senza indebolire i comportamenti verificati):
// - la lettura personale aggiunge `reviews`:
//   { adherence: Measure  (id 'review_adherence': review completate / review proposte nei piani storici dei giorni del periodo),
//     coverage: Measure & { needTargetIds, verifiedTargetIds, notVerifiedTargetIds }  (id 'review_coverage': target scaduti per FSRS
//       o da riconfermare nel periodo, mostrati o no, e quelli effettivamente verificati),
//     days: { planDay, planVersion, proposedTargetIds, completedTargetIds, notCompletedTargetIds }[]  (piano storico di ogni giorno),
//     return: { version, definition, firstSessionAt, sessionsPerWeek: number[], returnedInFirstWeek: 'yes' | 'no' | 'not_yet_observable' } };
//   Measure = { id, version, definition, value, denominator: { description, value }, sampleSize, unmeasured, period } (come I03);
// - una «sessione» del ritorno è l'avvio di una sessione di studio («Parti da qui» / cambio nodo); la finestra va dal secondo al
//   settimo giorno dalla prima, giorni interi in UTC;
// - nella pagina la lettura ha la lista 'Piano di review per giorno' con un elemento `review-day-<planDay>` che dice in parole quante
//   review sono state proposte, completate e non completate, e le misure «Adesione alle sessioni» e «Copertura del bisogno reale».
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { chromium, type Browser } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type ReviewPlan = { version: number; planDay: string; timeZone: string; projects: { projectId: string; items: { targetId: string }[] }[]; reentry: { eventId: string } | null };
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; memory: { dueAt?: string | null } & Record<string, unknown> };
type Measure = {
  id: string; version: string; definition: string; value: number | null; denominator: { description: string; value: number };
  sampleSize: number; unmeasured: { count: number; description: string }; period: { from: string; to: string };
};
type ReviewDay = { planDay: string; planVersion: number; proposedTargetIds: string[]; completedTargetIds: string[]; notCompletedTargetIds: string[] };
type ReturnReading = { version: string; definition: string; firstSessionAt: string | null; sessionsPerWeek: number[]; returnedInFirstWeek: 'yes' | 'no' | 'not_yet_observable' };
type Reading = {
  calculatedAt: string;
  observedRecall: { byConcept: { verifiedTargets: { targetId: string; success: boolean }[] }[]; notLearned: { targetId: string; success: boolean }[] };
  retention: { windows: { days: number; status: 'assessable' | 'not_assessable'; failures: number | null }[] };
  fsrs: { targetId: string; dueAt: string | null }[];
  reviews: {
    adherence: Measure;
    coverage: Measure & { needTargetIds: string[]; verifiedTargetIds: string[]; notVerifiedTargetIds: string[] };
    days: ReviewDay[];
    return: ReturnReading;
  };
};

const EMAIL = 'i18@example.test';
const PASSWORD = 'a-long-i18-password';
const TOPIC = 'Basi SQL';
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const ITEM_SECONDS = 45;
const ADMIN_WORDS = /adherence|coverage|aderenz|adesion|copertur|sessionsPerWeek|returnedInFirstWeek|review-reading/i;
const performanceId = crypto.randomUUID();
// Five targets of «basics» and one of «indexes»: the return samples one per concept, the other four stay due and unshown.
const ROADMAP = {
  concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] as string[] }, { id: 'indexes', title: 'Indici', prerequisiteIds: [] as string[] }],
  targets: [
    { id: 'z1', conceptId: 'basics' }, { id: 'z2', conceptId: 'basics' }, { id: 'z3', conceptId: 'basics' },
    { id: 'z4', conceptId: 'basics' }, { id: 'z5', conceptId: 'basics' }, { id: 'a1', conceptId: 'indexes' },
  ],
};
const ALL_TARGETS = ROADMAP.targets.map(({ id }) => id).sort();

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let browser: Browser | undefined;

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

function stream(response: ServerResponse, model: string, name: string, output: unknown): void {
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
        concepts: ROADMAP.concepts.map((concept) => ({ ...concept, estimatedMinutes: 30 })),
        targets: ROADMAP.targets.map(({ id, conceptId }) => ({ id, conceptId, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ROADMAP.concepts.map(({ id }) => id) }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      stream(response, input.model, 'submit_exercise_draft', { item: {
        itemId: preparation.itemId ?? `i18-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 'z1', targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: ITEM_SECONDS, version: 1, status: 'draft',
      } });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
    } else if (input.model === 'tutor') {
      stream(response, input.model, name, { conceptId: 'basics', intent: 'Commentare la prova', presentation: { message: 'Vediamo il prossimo ripasso.' } });
    } else {
      response.writeHead(500).end();
    }
  });
});

async function signIn(): Promise<void> {
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

async function start(): Promise<void> {
  cookie = '';
  generated = 0;
  nowMs = START;
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) } });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
  // External telemetry off: the personal reading must not depend on it.
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
}

async function travel(days: number): Promise<void> {
  nowMs = environment!.clock.now().getTime() + days * DAY;
  await environment!.restart();
  await signIn();
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

const planTargets = (plan: ReviewPlan, projectId: string) => (plan.projects.find((project) => project.projectId === projectId)?.items ?? []).map(({ targetId }) => targetId);
const wholeDay = (planDay: string) => ({ from: `${planDay}T00:00:00.000Z`, to: `${planDay}T23:59:59.999Z` });

async function readingOf(projectId: string, period?: { from: string; to: string }): Promise<Reading> {
  const query = period ? `?from=${encodeURIComponent(period.from)}&to=${encodeURIComponent(period.to)}` : '';
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/progress-reading${query}`);
  expect(response.status).toBe(200);
  return await response.json() as Reading;
}

async function historyOf(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events.sort((left, right) => left.seq - right.seq);
    before = page.nextBefore;
  }
}

async function memoryOf(projectId: string): Promise<MemoryEntry[]> {
  const lastSeq = Math.max(0, ...(await historyOf(projectId)).map(({ seq }) => seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  return (await response.json() as { memory: MemoryEntry[] }).memory;
}

async function approvedProject(): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: TOPIC, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  const preparations: AcceptedReceipt[] = [];
  for (const { id } of [...ROADMAP.targets, ...ROADMAP.targets]) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: id, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 180_000 }).toBe(true);
  return projectId;
}

async function answerExercise(projectId: string, exercise: ExerciseView): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function passTarget(projectId: string, targetId: string): Promise<void> {
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
  const exerciseId = receipt.refs.exerciseId!;
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  await answerExercise(projectId, await client.getExercise(projectId, exerciseId));
}

async function openSessionExercise(projectId: string, sessionId: string): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = ((await client.getProject(projectId)).exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

/** The historical part of a reading: what a replanning must never rewrite. */
const historical = (reading: Reading) => ({ adherence: reading.reviews.adherence, coverage: reading.reviews.coverage, days: reading.reviews.days });

describe('I18 acceptance: adesione e copertura distinte sui piani storici, ritorno nella prima settimana, vista solo personale', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
    browser = await chromium.launch();
  }, 120_000);

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('dopo pausa, rientro e ripianificazione il giorno storico conserva proposte, completate e non completate; il bisogno conta anche le scadenze non mostrate', async () => {
    await start();
    const projectId = await approvedProject();
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basics' });
    for (const { id } of ROADMAP.targets) await passTarget(projectId, id);

    // Day 1: the first week is not over, so the return cannot be read yet; it is not a «no».
    await travel(1);
    const early = await readingOf(projectId);
    expect(early.reviews.return).toMatchObject({ returnedInFirstWeek: 'not_yet_observable', sessionsPerWeek: [1] });
    expect(early.reviews.return.definition).toMatch(/second|secondo/i);
    expect(early.reviews.return.version).toEqual(expect.any(String));

    // Day 10, after a pause: the return plan proposes two samples within two minutes.
    await travel(9);
    const plan = await reviewPlan();
    expect(plan.reentry).not.toBeNull();
    expect(plan.timeZone).toBe('UTC');
    expect([...planTargets(plan, projectId)].sort()).toEqual(['a1', 'z1']);
    const memoryBefore = await memoryOf(projectId);
    const seqBeforeReview = Math.max(...(await historyOf(projectId)).map(({ seq }) => seq));

    // One review done, then the learner leaves: the other proposal stays proposed and not completed.
    const sessionId = (await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version })).refs.sessionId!;
    const first = await openSessionExercise(projectId, sessionId);
    await answerExercise(projectId, first);
    const left = ['a1', 'z1'].find((targetId) => targetId !== first.targetId)!;

    const period = wholeDay(plan.planDay);
    await expect.poll(async () => (await readingOf(projectId, period)).reviews.days.find(({ planDay }) => planDay === plan.planDay)?.completedTargetIds ?? [], { timeout: 60_000 })
      .toEqual([first.targetId]);
    const returnDay = await readingOf(projectId, period);
    const day = returnDay.reviews.days.find(({ planDay }) => planDay === plan.planDay)!;
    expect([...day.proposedTargetIds].sort()).toEqual(['a1', 'z1']);
    expect(day.notCompletedTargetIds).toEqual([left]);

    // Adherence: reviews done against the reviews of the day's plan.
    const { adherence, coverage } = returnDay.reviews;
    expect(adherence).toMatchObject({ id: 'review_adherence', value: 0.5, denominator: { value: 2 }, sampleSize: 2, period });
    // Coverage: every target due (or to reconfirm) that day, shown or not, against those really verified.
    expect(coverage).toMatchObject({ id: 'review_coverage', denominator: { value: 6 }, period });
    expect(coverage.value).toBeCloseTo(1 / 6, 6);
    expect([...coverage.needTargetIds].sort()).toEqual(ALL_TARGETS);
    expect(coverage.verifiedTargetIds).toEqual([first.targetId]);
    expect([...coverage.notVerifiedTargetIds].sort()).toEqual(ALL_TARGETS.filter((targetId) => targetId !== first.targetId));
    const shown = new Set((await historyOf(projectId)).filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === plan.planDay)
      .flatMap(({ data }) => (data.items as { targetId: string }[]).map(({ targetId }) => targetId)));
    expect(coverage.needTargetIds.filter((targetId) => !shown.has(targetId)).sort()).toEqual(['z2', 'z3', 'z4', 'z5']);
    // Two measures, each with its own definition, version and denominator.
    expect(adherence.definition).not.toBe(coverage.definition);
    expect(adherence.denominator.description).not.toBe(coverage.denominator.description);
    for (const measure of [adherence, coverage]) expect(measure).toMatchObject({ version: expect.any(String), definition: expect.stringMatching(/\S/), unmeasured: { count: expect.any(Number) } });

    // A review not done is not a failed recall, and an FSRS due date is never read as the plan.
    expect(returnDay.observedRecall.byConcept.flatMap(({ verifiedTargets }) => verifiedTargets).filter(({ targetId }) => targetId === left)).toEqual([]);
    expect(returnDay.observedRecall.notLearned.filter(({ targetId }) => targetId === left)).toEqual([]);
    // A window without any eligible recall is «non valutabile» (I07: `failures` null): it holds no failed recall either.
    for (const window of returnDay.retention.windows) expect(window.status === 'assessable' ? window.failures : 0).toBe(0);
    expect((await historyOf(projectId)).filter(({ type, seq, data }) => seq > seqBeforeReview && type === 'exercise_evaluation_completed' && data.targetId === left)).toEqual([]);
    for (const targetId of [left, 'z4', 'z5']) {
      expect(returnDay.fsrs.find((entry) => entry.targetId === targetId)!.dueAt).toBe(memoryBefore.find((entry) => entry.targetId === targetId)!.memory.dueAt);
    }

    // The return: the first session on day 0 and none between the second and the seventh day.
    expect(returnDay.reviews.return.returnedInFirstWeek).toBe('no');
    expect(returnDay.reviews.return.sessionsPerWeek[0]).toBe(1);

    // Next day: a new plan, then a replanning (a shorter duration). The return day keeps everything, denominators included.
    const historicalVersions = JSON.stringify((await historyOf(projectId)).filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === plan.planDay));
    await travel(1);
    const nextDay = await reviewPlan();
    expect(nextDay.planDay).not.toBe(plan.planDay);
    const memoryNext = await memoryOf(projectId);
    const replanned = await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    expect(replanned.planVersion).toBeGreaterThan(nextDay.version);
    expect(await memoryOf(projectId)).toEqual(memoryNext);
    const afterReplan = await readingOf(projectId, period);
    expect(historical(afterReplan)).toEqual(historical(returnDay));
    expect(JSON.stringify((await historyOf(projectId)).filter(({ type, data }) => type === 'review_plan_versioned' && data.planDay === plan.planDay))).toBe(historicalVersions);
    // The distributed residuals keep their FSRS due date: the plan day is not a deadline.
    const distributed = (await readingOf(projectId)).fsrs.filter(({ targetId }) => ['z2', 'z3', 'z4', 'z5'].includes(targetId));
    for (const entry of distributed) expect(entry.dueAt).toBe(memoryBefore.find(({ targetId }) => targetId === entry.targetId)!.memory.dueAt);

    // The page reads the same history in words, with the two measures apart.
    const context = await browser!.newContext({ baseURL: environment!.baseUrl! });
    try {
      const separator = cookie.indexOf('=');
      await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment!.baseUrl! }]);
      const page = await context.newPage();
      await page.goto(`/#project-${projectId}-progressi`);
      const reading = page.getByRole('region', { name: `Lettura personale per ${TOPIC}` });
      const dayItem = reading.getByRole('list', { name: 'Piano di review per giorno' }).getByTestId(`review-day-${plan.planDay}`);
      await dayItem.waitFor({ timeout: 60_000 });
      const dayText = await dayItem.innerText();
      expect(dayText).toMatch(/\b2\b[^.\d]*propost/i);
      expect(dayText).toMatch(/\b1\b[^.\d]*completat/i);
      expect(dayText).toMatch(/\b1\b[^.\d]*non completat/i);
      expect(dayText).not.toMatch(/fallit|sbagliat|non ricordat|dimenticat/i);
      const measures = await reading.getByRole('list', { name: 'Misure' }).innerText();
      expect(measures).toMatch(/Adesione alle sessioni/);
      expect(measures).toMatch(/Copertura del bisogno reale/);
    } finally {
      await context.close();
    }
  }, 1_200_000);

  it('una seconda sessione al terzo giorno è un ritorno; la lettura è del solo titolare e l’amministrazione non ne ha una vista', async () => {
    await start();
    const projectId = await approvedProject();
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'basics' });
    expect((await readingOf(projectId)).reviews.return.returnedInFirstWeek).toBe('not_yet_observable');

    await travel(3);
    const snapshot = await client.getProject(projectId);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId: 'indexes' });
    const reading = await readingOf(projectId);
    expect(reading.reviews.return).toMatchObject({ returnedInFirstWeek: 'yes', sessionsPerWeek: [2] });
    expect(Date.parse(reading.reviews.return.firstSessionAt!)).toBe(START);

    // Personal: another account cannot read it, and no administrative surface carries anyone's adherence or return.
    const other = await client.createAccount({ email: 'i18-other@example.test', password: 'a-long-i18-other-password', birthYear: 1991 });
    const login = await fetch(`${environment!.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-i18-other-password' }) });
    const otherCookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    expect([403, 404]).toContain((await fetch(`${environment!.baseUrl}/api/projects/${projectId}/progress-reading`, { headers: { cookie: otherCookie } })).status);
    expect(JSON.stringify(await client.listAccounts())).not.toMatch(ADMIN_WORDS);
    const diagnostics = await authenticatedFetch(`${environment!.baseUrl}/api/admin/diagnostics`);
    expect(diagnostics.status).toBe(200);
    expect(await diagnostics.text()).not.toMatch(ADMIN_WORDS);
  }, 900_000);
});

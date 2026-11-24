// File: tests/V07-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di V07; l'implementer può adattarlo annotando le modifiche, senza indebolirlo.
//
// API ipotizzate:
// - GET /api/review-plan aggiunge `reentry: { eventId, occurredAt, referenceProjectId, referenceNodeId, orderReason } | null`,
//   non null nel piano costruito al rientro; `orderReason` è la sola frase autorizzata («partendo da ciò che serve per *Join*»);
// - fatto `review_reentry_recorded` sul log del progetto dell'ultima attività effettiva, data { eventId, referenceActivityId,
//   referenceProjectId, referenceNodeId, planVersion }; `review_plan_versioned` con trigger 'reentry' e `reentryEventId`;
// - a pari scadenza l'ordine ordinario usa l'id del target (come in V05-review-help).
// Fuori da questi test: generazione dell'item mancante, `hold`/guasto e `plannedFor` (non esposto dall'API).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Roadmap = { concepts: { id: string; title: string; prerequisiteIds: string[] }[]; targets: { id: string; conceptId: string }[] };
type PlanItem = { targetId: string; conceptId: string; reason: string; estimatedDurationSeconds: number };
type Reentry = { eventId: string; occurredAt: string; referenceProjectId: string; referenceNodeId: string; orderReason: string };
type ReviewPlan = {
  version: number;
  budgetSeconds: number;
  totalEstimatedSeconds: number;
  projects: { projectId: string; status: string; items: PlanItem[] }[];
  reentry?: Reentry | null;
};
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type MemoryEntry = { targetId: string; targetRevision: string; memory: { status: string; dueAt?: string | null } };

const EMAIL = 'v07@example.test';
const PASSWORD = 'a-long-v07-password';
const performanceId = crypto.randomUUID();

// fondamenti ← basi ← join; indici sta a parte. Nomi dei target: ordine ordinario a1, m1, y1, z1, z2.
const ROADMAP_ONE: Roadmap = {
  concepts: [
    { id: 'foundations', title: 'Fondamenti', prerequisiteIds: [] },
    { id: 'basics', title: 'Basi', prerequisiteIds: ['foundations'] },
    { id: 'joins', title: 'Join', prerequisiteIds: ['basics'] },
    { id: 'indexes', title: 'Indici', prerequisiteIds: [] },
  ],
  targets: [
    { id: 'y1', conceptId: 'foundations' }, { id: 'z1', conceptId: 'basics' }, { id: 'z2', conceptId: 'basics' },
    { id: 'm1', conceptId: 'joins' }, { id: 'a1', conceptId: 'indexes' }, { id: 'a2', conceptId: 'indexes' },
  ],
};
const ROADMAP_JOINS: Roadmap = {
  concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] }, { id: 'joins', title: 'Join', prerequisiteIds: ['basics'] }],
  targets: [{ id: 'z1', conceptId: 'basics' }, { id: 'j1', conceptId: 'joins' }],
};
const ROADMAP_INDEXES: Roadmap = {
  concepts: [{ id: 'alpha', title: 'Indici', prerequisiteIds: [] }, { id: 'beta', title: 'Indici composti', prerequisiteIds: ['alpha'] }],
  targets: [{ id: 'a1', conceptId: 'alpha' }, { id: 'b1', conceptId: 'beta' }],
};

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let roadmap: Roadmap = ROADMAP_ONE;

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

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'roadmap') {
      output = {
        version: '1',
        concepts: roadmap.concepts.map((concept) => ({ ...concept, estimatedMinutes: 30 })),
        targets: roadmap.targets.map(({ id, conceptId }) => ({ id, conceptId, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: roadmap.concepts.map(({ id }) => id) }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: {
        itemId: preparation.itemId ?? `v07-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 'a1',
        targetRevision: preparation.targetRevision ?? '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
        type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${preparation.targetId} ${generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function start(): Promise<void> {
  cookie = '';
  generated = 0;
  now = new Date('2026-11-17T10:00:00.000Z');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) } });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) {
    await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }
}

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * 86_400_000);
  await environment!.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  // Opening the app: a login is an access, never study.
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

function planTargets(plan: ReviewPlan, projectId: string): string[] {
  return (plan.projects.find((project) => project.projectId === projectId)?.items ?? []).map(({ targetId }) => targetId);
}

async function historyOf(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

const reentryFacts = (events: readonly HistoryEvent[]) => events.filter(({ type }) => type === 'review_reentry_recorded');
const reentryVersions = (events: readonly HistoryEvent[]) => events.filter(({ type, data }) => type === 'review_plan_versioned' && data.trigger === 'reentry');

async function memoryOf(projectId: string): Promise<{ memory: MemoryEntry[] }> {
  const lastSeq = Math.max(0, ...(await historyOf(projectId)).map(({ seq }) => seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as { memory: MemoryEntry[]; atSeq?: number };
  delete memory.atSeq;
  return memory;
}

const memoryEntry = (memory: { memory: MemoryEntry[] }, targetId: string) => memory.memory.find((entry) => entry.targetId === targetId);

async function waitForEvent(projectId: string, after: number, name: string): Promise<void> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/events?after=${after}&protocol=1`, { signal: AbortSignal.timeout(60_000) });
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
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function approvedProject(topic: string, structure: Roadmap, extraItemsFor: readonly string[] = []): Promise<string> {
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
  // A second ready item per target (a review does not reuse the item a target was learned with), plus the extra ones asked for.
  const preparations: AcceptedReceipt[] = [];
  for (const targetId of [...structure.targets.map(({ id }) => id), ...extraItemsFor]) {
    preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
  }
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 120_000 }).toBe(true);
  return projectId;
}

async function administer(projectId: string, targetId: string): Promise<string> {
  const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
  const exerciseId = receipt.refs.exerciseId;
  if (!exerciseId) throw new Error(`No exercise was administered for ${targetId}.`);
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  return exerciseId;
}

async function submitAnswer(projectId: string, exerciseId: string, correct = true): Promise<void> {
  await client.submitExerciseAnswer(projectId, {
    commandId: newCommandId(), exerciseId,
    answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } },
  });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
}

async function closeDifficulty(projectId: string, exerciseId: string): Promise<ExerciseView> {
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  return client.getExercise(projectId, exerciseId);
}

/** One effective study activity on the target: a pass at L2. */
async function passTarget(projectId: string, targetId: string): Promise<void> {
  const exerciseId = await administer(projectId, targetId);
  await submitAnswer(projectId, exerciseId);
  const evaluated = await closeDifficulty(projectId, exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('The evaluation did not finish.');
  expect(evaluated.evidence.outcome).toBe('pass');
}

async function openSessionExercise(projectId: string, sessionId: string): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = ((await client.getProject(projectId)).exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function activate(projectId: string, nodeId: string): Promise<void> {
  const snapshot = await client.getProject(projectId);
  await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: snapshot.focus.activationVersion, nodeId });
}

describe('V07 acceptance: un solo piano di rientro campionato, senza toccare la memoria', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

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

  it('crea un solo rientro con prerequisiti prima, un richiamo per concetto e scadenze intatte; senza studio precedente nessun rientro', async () => {
    await start();
    const projectId = await approvedProject('Join SQL', ROADMAP_ONE, ['a2']);

    // Primo accesso dopo giorni senza alcuno studio: non è un rientro.
    await travel(3);
    expect((await client.getStudyActivity()).pause.state).toBe('first_access');
    expect((await reviewPlan()).reentry ?? null).toBeNull();
    expect(reentryFacts(await historyOf(projectId))).toEqual([]);

    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    for (const targetId of ['y1', 'z1', 'z2', 'a1', 'a2']) await passTarget(projectId, targetId);
    // a2 è impegnato: una risposta in attesa della difficoltà, quindi in valutazione, in una sessione poi sospesa.
    await activate(projectId, 'indexes');
    const engagedId = await administer(projectId, 'a2');
    await submitAnswer(projectId, engagedId);
    // L'ultima attività effettiva è su join.
    await activate(projectId, 'joins');
    await passTarget(projectId, 'm1');
    expect((await client.getStudyActivity()).lastStudyActivity).toMatchObject({ projectId, targetIds: ['m1'] });

    const memoryBeforePause = await memoryOf(projectId);
    const seqBeforePause = (await client.getProject(projectId)).asOfSeq;

    // Primo accesso utile dopo la pausa, da più schede insieme.
    await travel(10);
    const accesses = await Promise.all([reviewPlan(), reviewPlan(), client.getProject(projectId).then(() => reviewPlan())]);
    await waitForEvent(projectId, seqBeforePause, 'review_reentry_recorded');
    const plan = await reviewPlan();
    const reentry = plan.reentry;
    if (!reentry) throw new Error('The return plan does not expose its reentry.');
    for (const access of accesses) expect(access.reentry?.eventId ?? reentry.eventId).toBe(reentry.eventId);
    expect(reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'joins', orderReason: expect.stringContaining('Join') });
    expect(reentry.orderReason).not.toMatch(/rientr|assenz|giorn|pers[ei]/i);

    // Prerequisiti diretti e indiretti di join, poi l'ordine ordinario; un solo target per concetto; a2 impegnato escluso.
    expect(planTargets(plan, projectId)).toEqual(['y1', 'z1', 'a1', 'm1']);
    const concepts = plan.projects.flatMap((project) => project.items.map(({ conceptId }) => conceptId));
    expect(new Set(concepts).size).toBe(concepts.length);
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);

    // Refresh, riapertura e riavvio non creano un secondo rientro né un'altra versione, ancora prima di nuovo studio.
    await reviewPlan();
    await travel(0);
    const again = await reviewPlan();
    expect(again.version).toBe(plan.version);
    expect(again.reentry?.eventId).toBe(reentry.eventId);
    const history = await historyOf(projectId);
    expect(reentryFacts(history).map(({ data }) => data.eventId)).toEqual([reentry.eventId]);
    expect(reentryVersions(history).map(({ data }) => [data.version, data.reentryEventId])).toEqual([[plan.version, reentry.eventId]]);

    // Le scadenze FSRS restano quelle originali; la risposta in valutazione non è riassegnata.
    expect(await memoryOf(projectId)).toEqual(memoryBeforePause);
    expect(await client.getExercise(projectId, engagedId)).toMatchObject({ exerciseId: engagedId, phase: 'difficulty_pending' });

    // Il richiamo campionato aggiorna solo il target verificato, non l'altro target dello stesso concetto.
    const receipt = await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: again.version });
    const sessionId = receipt.refs.sessionId!;
    const first = await openSessionExercise(projectId, sessionId);
    expect(first.targetId).toBe('y1');
    await submitAnswer(projectId, first.exerciseId);
    await closeDifficulty(projectId, first.exerciseId);
    const review = (await client.getProject(projectId)).review!;
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version });
    const sampled = await openSessionExercise(projectId, sessionId);
    expect(sampled.targetId).toBe('z1');
    await submitAnswer(projectId, sampled.exerciseId);
    await closeDifficulty(projectId, sampled.exerciseId);
    const memoryAfter = await memoryOf(projectId);
    expect(memoryEntry(memoryAfter, 'z1')).not.toEqual(memoryEntry(memoryBeforePause, 'z1'));
    for (const targetId of ['z2', 'a1', 'a2', 'm1']) expect(memoryEntry(memoryAfter, targetId)).toEqual(memoryEntry(memoryBeforePause, targetId));
    expect(reentryFacts(await historyOf(projectId))).toHaveLength(1);
  }, 900_000);

  it('con più progetti parte dai prerequisiti del nodo dell’ultimo studio, non dell’ultima pagina aperta, entro il budget unico', async () => {
    await start();
    const indexes = await approvedProject('Indici', ROADMAP_INDEXES);
    const joins = await approvedProject('Join SQL', ROADMAP_JOINS);
    // Due minuti: entrano due richiami da 45 secondi, non tre.
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    for (const targetId of ['a1', 'b1']) await passTarget(indexes, targetId);
    await passTarget(joins, 'z1');
    await passTarget(joins, 'j1');
    const lastStudy = (await client.getStudyActivity()).lastStudyActivity;
    expect(lastStudy).toMatchObject({ projectId: joins, targetIds: ['j1'] });

    // Poi il learner apre l'altro progetto sul nodo composto: è una pagina, non studio.
    await activate(indexes, 'beta');
    expect((await client.getStudyActivity()).lastStudyActivity).toEqual(lastStudy);
    const seqBefore = { indexes: (await client.getProject(indexes)).asOfSeq, joins: (await client.getProject(joins)).asOfSeq };
    const memoryBefore = { indexes: await memoryOf(indexes), joins: await memoryOf(joins) };

    await travel(10);
    await Promise.all([reviewPlan(), reviewPlan(), client.getProject(indexes), client.getProject(joins)]);
    await waitForEvent(joins, seqBefore.joins, 'review_reentry_recorded');
    const plan = await reviewPlan();
    expect(plan.reentry).toMatchObject({ referenceProjectId: joins, referenceNodeId: 'joins', orderReason: expect.stringContaining('Join') });
    // Prima basi (prerequisito di join), poi l'ordine ordinario globale con pareggio deterministico, un concetto ciascuno.
    expect(planTargets(plan, joins)).toEqual(['z1']);
    expect(planTargets(plan, indexes)).toEqual(['a1']);
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);

    await travel(0);
    expect((await reviewPlan()).version).toBe(plan.version);
    const facts = [...reentryFacts(await historyOf(joins)), ...reentryFacts(await historyOf(indexes))];
    expect(new Set(facts.map(({ data }) => data.eventId))).toEqual(new Set([plan.reentry!.eventId]));
    expect(reentryFacts(await historyOf(joins))).toHaveLength(1);
    expect(await memoryOf(indexes)).toEqual(memoryBefore.indexes);
    expect(await memoryOf(joins)).toEqual(memoryBefore.joins);
  }, 900_000);
});

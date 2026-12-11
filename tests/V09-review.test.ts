// V09 review: a broken evaluation outside a return keeps its target planned. API, real worker, injected clock. (A return's broken
// sample, and a stop before the distribution fact, are in V09-acceptance.)
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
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
type Answer = 'right' | 'wrong' | 'half';

const EMAIL = 'v09@example.test';
const PASSWORD = 'a-long-v09-password';
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const ITEM_SECONDS = 45;
const performanceId = crypto.randomUUID();

// One Reviewer-graded target.
const ROADMAP_REVIEWED: Roadmap = {
  concepts: [{ id: 'reviewed', title: 'Revisionati', prerequisiteIds: [] }],
  targets: [{ id: 'r1', conceptId: 'reviewed' }],
};

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let roadmap: Roadmap = ROADMAP_REVIEWED;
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
  // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: new Date(nowMs) });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  const evaluated = await answerExercise(projectId, await client.getExercise(projectId, exerciseId), 'right');
  expect(evaluated).toMatchObject({ evidence: { outcome: 'pass' } });
}

describe('V09 review: a broken evaluation outside a return', () => {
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

  it('a broken evaluation outside a return never takes its target out of the plan: unchanged from before V09', async () => {
    // No return here: the pause is beyond what these ten days measure.
    await start({ limits: { significantPauseHours: 24 * 3650 } });
    const projectId = await approvedProject('Errori fuori dal rientro', ROADMAP_REVIEWED);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    await passTarget(projectId, 'r1');

    // A study exercise on r1 whose Reviewer breaks; the learner never asks again.
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'r1' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    const exercise = await client.getExercise(projectId, exerciseId);
    brokenItems.add(exercise.item!.itemId);
    await answerExercise(projectId, exercise, 'right', 'error');
    brokenItems.clear();
    const memory = await memoryOf(projectId);

    await travel(10);
    const plan = await reviewPlan();
    expect(plan.reentry).toBeNull();
    expect(planTargets(plan, projectId)).toContain('r1');
    expect(entryOf(await memoryOf(projectId), 'r1')).toEqual(entryOf(memory, 'r1'));
  }, 900_000);
});

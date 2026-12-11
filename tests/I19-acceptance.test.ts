// File: tests/I19-acceptance.test.ts
// Reali (integration/mvp): vista tester abilitata dall'amministratore e accesa dal titolare (`updateAccount`, `setTesterView`);
// GET /api/projects/:id/tester/elo (`administrations[].itemDifficulty.estimate`); GET /api/projects/:id/memory?atSeq= (istantanee);
// GET /api/review-plan, `set_review_duration`; patch della roadmap con `same_objective` (nuova revisione del target).
// API in prova:
// - GET /api/projects/:id/tester/memory (solo titolare, vista abilitata e accesa) →
//   { labels: { fsrsStatus, fsrsDueAt, plannedFor, exerciseEloDifficulty, memoryFsrsDifficulty, perceivedDifficulty },
//     targets: [{ targetId, targetRevision,
//                 fsrs: { status, dueAt, stability, difficulty, lastMemoryReviewAt },
//                 plan: { planDay, planVersion, reason: 'due' | 'needs_verification' } | null,
//                 snapshots: [{ eventId, eventSeq, memory }] }],
//     administrations: [{ exerciseId, targetId, targetRevision, responseSeconds,
//                         difficulties: { exerciseElo: number, memoryFsrs: number | null, perceived: 'easy' | 'effortful' | 'very_hard' | 'cannot_say' } }],
//     easyComparison: {
//       fastAnswerSeconds: number, definition: { fastEasy, others, comparableInterval },
//       intervals: [{ days: [from, to), fastEasy: { n, recalled }, others: { n, recalled }, comparable: boolean, difference: number | null }],
//       observations: [{ exerciseId, targetId, group: 'fast_easy' | 'others', intervalDays, recalled,
//                        basedOn: { eventId, eventSeq, memory } }],   // l'istantanea di memoria in vigore prima del richiamo
//       excluded: [{ exerciseId, targetId, reason: 'revision_changed' | 'no_comparable_interval' | 'no_next_recall' }] } };
// - «veloce» = tempo di risposta (consegna − somministrazione, orologio iniettato) ≤ `fastAnswerSeconds` (limite d'istanza, > 0);
//   «dichiarata facile» = difficoltà percepita 'easy'; il gruppo `fast_easy` richiede entrambe, tutte le altre risposte sono `others`;
// - l'osservazione è la coppia (risposta, richiamo successivo idoneo a FSRS sullo stesso target e revisione); l'intervallo è in giorni
//   fra le due; gli intervalli che non contengono entrambi i gruppi non sono confrontabili e non producono differenze;
// - nella pagina la vista tester ha il pannello `tester-memory-<projectId>` che usa le etichette di `labels`.
import { once } from 'node:events';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { chromium } from '@playwright/test';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };
type Memory = { status: string; dueAt: string | null; stability: number | null; difficulty: number | null; lastMemoryReviewAt: string | null } & Record<string, unknown>;
type MemoryEntry = { targetId: string; targetRevision: string; eventId: string; eventSeq: number; memory: Memory };
type Group = { n: number; recalled: number };
type Observation = { exerciseId: string; targetId: string; group: 'fast_easy' | 'others'; intervalDays: number; recalled: boolean; basedOn: { eventId: string; eventSeq: number; memory: Memory } };
type TesterMemory = {
  labels: { fsrsStatus: string; fsrsDueAt: string; plannedFor: string; exerciseEloDifficulty: string; memoryFsrsDifficulty: string; perceivedDifficulty: string };
  targets: {
    targetId: string; targetRevision: string;
    fsrs: { status: string; dueAt: string | null; stability: number | null; difficulty: number | null; lastMemoryReviewAt: string | null };
    plan: ({ planDay: string; planVersion: number; reason: 'due' | 'needs_verification' } & Record<string, unknown>) | null;
    snapshots: { eventId: string; eventSeq: number; memory: Memory }[];
  }[];
  administrations: { exerciseId: string; targetId: string; targetRevision: string; responseSeconds: number; difficulties: { exerciseElo: number; memoryFsrs: number | null; perceived: string } }[];
  easyComparison: {
    fastAnswerSeconds: number;
    definition: { fastEasy: string; others: string; comparableInterval: string };
    intervals: { days: [number, number]; fastEasy: Group; others: Group; comparable: boolean; difference: number | null }[];
    observations: Observation[];
    excluded: { exerciseId: string; targetId: string; reason: string }[];
  };
};

const EMAIL = 'i19@example.test';
const PASSWORD = 'a-long-i19-password';
const TOPIC = 'Join comparati';
const MINUTE = 60_000;
const DAY = 86_400_000;
const START = Date.parse('2026-11-17T10:00:00.000Z');
const performanceId = crypto.randomUUID();
// One target per concept, so that a return samples each of them. f1, x1, u1: fast and easy; o1: fast, effortful; s1: easy but slow.
const TARGETS = ['f1', 'o1', 's1', 'x1', 'u1'];

let nowMs = START;
let environment: TestEnvironment | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let nextPatch: unknown = null;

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
    if (name === 'propose_roadmap_patch') {
      stream(response, input.model, name, nextPatch);
    } else if (input.model === 'roadmap') {
      stream(response, input.model, name, {
        version: '1',
        concepts: TARGETS.map((id) => ({ id: `c-${id}`, title: `Concetto ${id}`, estimatedMinutes: 30, prerequisiteIds: [] })),
        targets: TARGETS.map((id) => ({ id, conceptId: `c-${id}`, revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: TARGETS.map((id) => `c-${id}`) }],
      });
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      stream(response, input.model, name, { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft });
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      stream(response, input.model, 'submit_exercise_draft', { item: {
        itemId: preparation.itemId ?? `i19-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 'f1', targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } });
    } else if (input.model === 'solver') {
      stream(response, input.model, 'submit_solver_feedback', { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false });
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
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(nowMs) }, limits: { fastAnswerSeconds: 20 } });
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
  // The home page asks the telemetry choice before anything else: made here, all off (as I18), so the page shows the tester view.
  await client.saveTelemetryPreferences({ account: { quality: false, content: false }, instance: { diagnostics: false, quality: false, content: false } });
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  const self = (await client.listAccounts()).find((account) => account.email === EMAIL)!;
  await client.updateAccount(self.accountId, { testerViewEnabled: true });
  await client.setTesterView({ active: true });
}

/** Moves the injected clock by `ms`: web and worker restart and read it again. */
async function advance(ms: number): Promise<void> {
  nowMs = environment!.clock.now().getTime() + ms;
  await environment!.restart();
  await signIn();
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
const entryOf = (memory: readonly MemoryEntry[], targetId: string) => memory.find((entry) => entry.targetId === targetId)!;

const testerMemoryUrl = (projectId: string) => `${environment!.baseUrl}/api/projects/${projectId}/tester/memory`;
async function testerMemory(projectId: string): Promise<TesterMemory> {
  const response = await authenticatedFetch(testerMemoryUrl(projectId));
  expect(response.status).toBe(200);
  return await response.json() as TesterMemory;
}
const viewTarget = (view: TesterMemory, targetId: string) => view.targets.find((target) => target.targetId === targetId)!;

async function approvedProject(): Promise<string> {
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic: TOPIC, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  await waitAdmitted(projectId, [...TARGETS, ...TARGETS]);
  return projectId;
}

async function waitAdmitted(projectId: string, targetIds: readonly string[]): Promise<void> {
  const preparations: AcceptedReceipt[] = [];
  for (const targetId of targetIds) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 180_000 }).toBe(true);
}

/**
 * A level-2 recall on the target. `firstOnRevision`: the target has no pass on its current revision yet, so its level-1 pass is recorded
 * first and the code asks the study exercise at level 2.
 */
async function administer(projectId: string, targetId: string, firstOnRevision = false): Promise<string> {
  if (firstOnRevision) await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: environment!.clock.now() });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
  return exerciseId;
}

async function answer(projectId: string, exerciseId: string, right: boolean, choice: 'easy' | 'effortful'): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

const keysOf = (value: unknown): string[] => value && typeof value === 'object'
  ? Object.entries(value as Record<string, unknown>).flatMap(([key, inner]) => [key, ...keysOf(inner)]) : [];
const containing = (intervals: TesterMemory['easyComparison']['intervals'], days: number) => intervals.find(({ days: [from, to] }) => from <= days && days < to);

describe('I19 acceptance: memoria e piano distinti nella vista tester, tre difficoltà, confronto delle risposte facili a intervalli uguali', () => {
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

  it('ripianifica senza spostare la scadenza FSRS, confronta a intervalli uguali e tiene fuori cambi di revisione e intervalli senza controparte', async () => {
    await start();
    const projectId = await approvedProject();

    // Day 0: f1, x1, u1 fast and easy; o1 fast but effortful; s1 declared easy after ten minutes (slow).
    const first: Record<string, string> = {};
    for (const [targetId, choice] of [['f1', 'easy'], ['o1', 'effortful'], ['x1', 'easy'], ['u1', 'easy']] as const) {
      first[targetId] = await administer(projectId, targetId, true);
      await answer(projectId, first[targetId]!, true, choice);
    }
    first.s1 = await administer(projectId, 's1', true);
    await advance(10 * MINUTE);
    await answer(projectId, first.s1!, true, 'easy');
    const memoryDay0 = await memoryOf(projectId);

    // No `Easy`: a pass declared easy and one declared effortful at the same instant leave the same FSRS memory (all but the target's identity:
    // its id, the card id FSRS takes from it, the evidences it rests on).
    const fsrsOnly = (memory: Memory) => ({ ...memory, targetId: null, supportEvidenceIds: null, card: { ...(memory.card as Record<string, unknown>), cardId: null } });
    expect(fsrsOnly(entryOf(memoryDay0, 'f1').memory)).toEqual(fsrsOnly(entryOf(memoryDay0, 'o1').memory));
    expect(JSON.stringify(await historyOf(projectId))).not.toMatch(/"rating":\s*("Easy"|4)\b/);

    // Three difficulties, three labels, three values from three sources.
    const elo = await client.getTesterElo(projectId);
    let view = await testerMemory(projectId);
    const labels = [view.labels.exerciseEloDifficulty, view.labels.memoryFsrsDifficulty, view.labels.perceivedDifficulty];
    expect(new Set(labels).size).toBe(3);
    expect(labels[0]).toMatch(/Elo/);
    expect(labels[1]).toMatch(/FSRS/);
    expect(labels[2]).toMatch(/percepit/i);
    const f1Answer = view.administrations.find(({ exerciseId }) => exerciseId === first.f1)!;
    expect(f1Answer.difficulties).toEqual({
      exerciseElo: elo.administrations.find(({ exerciseId }) => exerciseId === first.f1)!.itemDifficulty.estimate,
      memoryFsrs: entryOf(memoryDay0, 'f1').memory.difficulty,
      perceived: 'easy',
    });
    expect(f1Answer.difficulties.exerciseElo).not.toBe(f1Answer.difficulties.memoryFsrs);
    expect(view.administrations.find(({ exerciseId }) => exerciseId === first.o1)!.difficulties.perceived).toBe('effortful');
    expect(view.administrations.find(({ exerciseId }) => exerciseId === first.s1)!.responseSeconds).toBeGreaterThan(view.easyComparison.fastAnswerSeconds);
    expect(view.administrations.find(({ exerciseId }) => exerciseId === first.f1)!.responseSeconds).toBeLessThanOrEqual(view.easyComparison.fastAnswerSeconds);

    // Ten days later: a return plan. FSRS state, FSRS due date and plan are three different readings; the plan has no due date.
    await advance(10 * DAY);
    const plan = await client.getReviewPlan();
    const memoryAtReturn = await memoryOf(projectId);
    const beforeReplan = await testerMemory(projectId);
    expect(beforeReplan.labels.fsrsDueAt).toMatch(/FSRS/);
    expect(beforeReplan.labels.plannedFor).not.toMatch(/scadenz|FSRS/i);
    expect(beforeReplan.labels.fsrsStatus).not.toBe(beforeReplan.labels.fsrsDueAt);
    for (const targetId of TARGETS) {
      const target = viewTarget(beforeReplan, targetId);
      expect(target.fsrs.dueAt).toBe(entryOf(memoryAtReturn, targetId).memory.dueAt);
      expect(target.fsrs.status).toBe('scheduled');
      expect(target.plan).toMatchObject({ planDay: plan.planDay, planVersion: plan.version, reason: 'due' });
      expect(Object.keys(target.plan!)).not.toContain('dueAt');
      expect(target.plan!.planDay).not.toBe(target.fsrs.dueAt!.slice(0, 10));
    }

    // Replanning (a one-minute duration) changes the plan only: the FSRS due dates and memory stay where they were.
    const replanned = await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    expect(replanned.planVersion).toBeGreaterThan(plan.version);
    const afterReplan = await testerMemory(projectId);
    for (const targetId of TARGETS) expect(viewTarget(afterReplan, targetId).fsrs).toEqual(viewTarget(beforeReplan, targetId).fsrs);
    expect(afterReplan.targets.filter(({ plan: entry }) => entry !== null)).toHaveLength(1);
    for (const { plan: entry } of afterReplan.targets) if (entry) expect(entry.planVersion).toBe(replanned.planVersion);
    expect(await memoryOf(projectId)).toEqual(memoryAtReturn);

    // x1 changes revision before its next recall.
    nextPatch = { operations: [{ type: 'update_target', targetId: 'x1', change: { kind: 'same_objective', statement: 'Spiegare x1 con un esempio', requiredLevel: 2 } }] };
    const roadmapVersion = (await client.getProject(projectId)).roadmap!.version!;
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: roadmapVersion, request: 'Precisa x1 con un esempio' });
    await expect.poll(async () => (await client.getProject(projectId)).roadmapPatch?.status ?? null, { timeout: 90_000 }).toBe('proposed');
    const proposed = await client.getProject(projectId);
    const confirmed = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/commands/confirm_roadmap_patch`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ commandId: newCommandId(), workId: proposed.roadmapPatch!.workId, expectedRoadmapVersion: proposed.roadmap!.version, expectedPatchVersion: proposed.roadmapPatch!.version }),
    });
    expect(confirmed.status).toBe(200);
    await expect.poll(async () => (await client.getProject(projectId)).roadmap!.version, { timeout: 60_000 }).toBeGreaterThan(roadmapVersion);
    expect((await client.getProject(projectId)).roadmap!.proposal!.targets.find(({ id }) => id === 'x1')!.revision).not.toBe('1');
    await waitAdmitted(projectId, ['x1']);

    // The next recalls, all at the same instant: f1 recalled, o1 not, s1 recalled; x1 (new revision) not recalled.
    for (const [targetId, right] of [['f1', true], ['o1', false], ['s1', true], ['x1', false]] as const) {
      await answer(projectId, await administer(projectId, targetId, targetId === 'x1'), right, 'effortful');
    }
    const dayTenView = await testerMemory(projectId);
    const f1AtTen = dayTenView.easyComparison.observations.find(({ targetId }) => targetId === 'f1')!;

    // Twenty days later u1 is recalled, at an interval that no answer of the other group shares.
    await advance(20 * DAY);
    await answer(projectId, await administer(projectId, 'u1'), true, 'effortful');
    view = await testerMemory(projectId);
    const comparison = view.easyComparison;

    // The groups and the comparability are declared.
    expect(comparison.definition.fastEasy).toMatch(/facil/i);
    expect(comparison.definition.fastEasy).toContain(String(comparison.fastAnswerSeconds));
    expect(comparison.definition.others).toMatch(/\S/);
    expect(comparison.definition.comparableInterval).toMatch(/\S/);
    const observation = (targetId: string) => comparison.observations.find((entry) => entry.targetId === targetId);
    expect(observation('f1')).toMatchObject({ exerciseId: first.f1, group: 'fast_easy', recalled: true });
    expect(observation('o1')).toMatchObject({ exerciseId: first.o1, group: 'others', recalled: false });
    expect(observation('s1')).toMatchObject({ exerciseId: first.s1, group: 'others', recalled: true });
    // f1 and o1 were answered and recalled at the same instants: the same interval.
    expect(observation('f1')!.intervalDays).toBe(observation('o1')!.intervalDays);

    // The interval of the comparison: sizes and recalls per group, and a difference only because both groups are there.
    const tenDays = containing(comparison.intervals, observation('f1')!.intervalDays)!;
    expect(containing(comparison.intervals, observation('s1')!.intervalDays)).toBe(tenDays);
    expect(tenDays).toMatchObject({ fastEasy: { n: 1, recalled: 1 }, others: { n: 2, recalled: 1 }, comparable: true });
    expect(tenDays.difference).toBeCloseTo(0.5, 6);
    // Review I19: the interval is of one level and policy, says its sample is small, and «fast» is measured against the item's estimated duration.
    expect(tenDays).toMatchObject({ level: 2, policyVersion: 'fsrs-v1', smallSample: true });
    expect(observation('f1')).toMatchObject({ level: 2, exerciseType: 'completion', fastBasis: 'estimated_duration', fastLimitSeconds: 22.5 });

    // The revision change is excluded, never a failed recall of the fast and easy group.
    expect(comparison.observations.filter(({ targetId }) => targetId === 'x1')).toEqual([]);
    expect(comparison.excluded).toContainEqual(expect.objectContaining({ exerciseId: first.x1, targetId: 'x1', reason: 'revision_changed' }));
    // u1 has no counterpart at its interval: no advantage, no disadvantage, nowhere in a comparable interval.
    const u1 = observation('u1');
    if (u1) {
      const lonely = containing(comparison.intervals, u1.intervalDays)!;
      expect(lonely).not.toBe(tenDays);
      expect(lonely).toMatchObject({ others: { n: 0 }, comparable: false, difference: null });
    } else {
      expect(comparison.excluded).toContainEqual(expect.objectContaining({ exerciseId: first.u1, targetId: 'u1', reason: 'no_comparable_interval' }));
    }
    expect(comparison.intervals.filter(({ comparable }) => comparable).reduce((sum, { fastEasy }) => sum + fastEasy.n, 0)).toBe(1);
    for (const interval of comparison.intervals) if (!interval.comparable) expect(interval.difference).toBeNull();
    // Recall only: the Reviewer's calibration is not mixed into the comparison.
    expect(keysOf(comparison).filter((key) => /reviewer|calibrat|criteri|grade/i.test(key))).toEqual([]);

    // History reads the snapshots of that time: f1's recall rests on its day-0 snapshot, not on its current state, and does not change.
    expect(observation('f1')!.basedOn).toEqual({ eventId: entryOf(memoryDay0, 'f1').eventId, eventSeq: entryOf(memoryDay0, 'f1').eventSeq, memory: entryOf(memoryDay0, 'f1').memory });
    expect(observation('f1')!.basedOn.memory).not.toEqual(entryOf(await memoryOf(projectId), 'f1').memory);
    expect(observation('f1')).toEqual(f1AtTen);
    const f1Snapshots = viewTarget(view, 'f1').snapshots;
    expect(f1Snapshots.length).toBeGreaterThanOrEqual(2);
    expect(f1Snapshots[0]).toEqual({ eventId: entryOf(memoryDay0, 'f1').eventId, eventSeq: entryOf(memoryDay0, 'f1').eventSeq, memory: entryOf(memoryDay0, 'f1').memory });
    expect(f1Snapshots.map(({ eventSeq }) => eventSeq)).toEqual([...f1Snapshots.map(({ eventSeq }) => eventSeq)].sort((left, right) => left - right));

    // The page uses the same labels: the planned day is never shown as the memory's deadline.
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ baseURL: environment!.baseUrl! });
      const separator = cookie.indexOf('=');
      await context.addCookies([{ name: cookie.slice(0, separator), value: cookie.slice(separator + 1), url: environment!.baseUrl! }]);
      const page = await context.newPage();
      await page.goto(`/#project-${projectId}`);
      const panel = page.getByTestId(`tester-memory-${projectId}`);
      await panel.waitFor({ timeout: 60_000 });
      // As the operations panel (I12, F3): the view reads the whole history only when the tester asks for it.
      await page.getByTestId(`tester-memory-open-${projectId}`).click();
      await page.getByTestId(`tester-memory-fast-easy-${projectId}`).waitFor({ timeout: 60_000 });
      const text = await panel.innerText();
      for (const label of Object.values(view.labels)) expect(text).toContain(label);
      expect(text).toContain(comparison.definition.fastEasy);
      expect(text).toMatch(/campione piccolo/i);
      expect(text).not.toMatch(/scadenza (della memoria )?pianificat/i);
    } finally {
      await browser.close();
    }

    // Calibration and recall stay apart, by behaviour (strengthened, decisions/I19.md): another saved Elo prediction changes the Reviewer's
    // calibration and leaves the memory view as it was; another declared difficulty changes the comparison and leaves the calibration as it was.
    const database = createDatabase(environment!.databaseUrl);
    const rewrite = async (statement: string, values: unknown[]) => {
      const connection = await database.pool.connect();
      try {
        await connection.query('BEGIN');
        // Past the immutability triggers of the administration: a fact the product never rewrites, changed here only to vary one input.
        await connection.query('SET LOCAL session_replication_role = replica');
        await connection.query(statement, values);
        await connection.query('COMMIT');
      } finally {
        connection.release();
      }
    };
    try {
      const calibrationBefore = await client.getTesterEloCalibration(projectId);
      const memoryBefore = await testerMemory(projectId);
      await rewrite(`UPDATE exercise_administrations SET elo_prediction = jsonb_set(elo_prediction, '{predictedValue}', to_jsonb($2::float8)) WHERE id = $1`, [first.f1, 0.97]);
      const calibrationAfter = await client.getTesterEloCalibration(projectId);
      expect(calibrationAfter).not.toEqual(calibrationBefore);
      expect(await testerMemory(projectId)).toEqual(memoryBefore);
      await rewrite(`UPDATE exercise_administrations SET perceived_difficulty = 'easy' WHERE id = $1`, [first.o1]);
      const memoryAfter = await testerMemory(projectId);
      expect(memoryAfter.easyComparison.observations.find(({ exerciseId }) => exerciseId === first.o1)!.group).toBe('fast_easy');
      expect(containing(memoryAfter.easyComparison.intervals, observation('o1')!.intervalDays)).toMatchObject({ fastEasy: { n: 2, recalled: 1 }, others: { n: 1, recalled: 1 } });
      expect(memoryAfter.targets).toEqual(memoryBefore.targets);
      expect(await client.getTesterEloCalibration(projectId)).toEqual(calibrationAfter);
    } finally {
      await database.pool.end();
    }

    // Owner only, with the view on; ordinary answers do not carry it.
    expect(JSON.stringify(await client.getProject(projectId))).not.toMatch(/easyComparison|fastAnswerSeconds/);
    expect((await fetch(testerMemoryUrl(projectId))).status).toBe(401);
    expect((await authenticatedFetch(testerMemoryUrl(crypto.randomUUID()))).status).toBe(404);
    await client.setTesterView({ active: false });
    expect([403, 404]).toContain((await authenticatedFetch(testerMemoryUrl(projectId))).status);
  }, 1_200_000);
});

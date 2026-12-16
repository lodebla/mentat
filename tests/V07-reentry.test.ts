// V07: the return after a significant pause on histories written before V07, and the sampled item Exercises has to generate.
// - A history whose study predates the fact `study_activity_recorded` (V06) and whose plan facts predate V07 (no `reentryEventId`) stays
//   readable; the return is recorded only at the learner's first access, never published afterwards by a migration or a restart.
// - A sampled priority target with no ready item goes through the real generation and validation of Exercises, once: a `hold` gives no
//   outcome and no new request, no other target of the concept replaces it, and the admitted item joins the same day's plan.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import { markForReview } from './fixtures/review-stop';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Roadmap = { concepts: { id: string; title: string; prerequisiteIds: string[] }[]; targets: { id: string; conceptId: string }[] };
type ReviewPlan = {
  version: number;
  projects: { projectId: string; items: { targetId: string }[] }[];
  reentry: { eventId: string; referenceProjectId: string; referenceNodeId: string | null; orderReason: string | null } | null;
};
type HistoryEvent = { type: string; seq: number; data: Record<string, unknown> };

const EMAIL = 'v07-reentry@example.test';
const PASSWORD = 'a-long-v07-reentry-password';
const performanceId = crypto.randomUUID();

const ROADMAP_JOINS: Roadmap = {
  concepts: [{ id: 'basics', title: 'Basi', prerequisiteIds: [] }, { id: 'joins', title: 'Join', prerequisiteIds: ['basics'] }],
  targets: [{ id: 'z1', conceptId: 'basics' }, { id: 'j1', conceptId: 'joins' }],
};
// Join needs Basi and Insiemi. Basi has two targets: z1 is its priority target.
const ROADMAP_SAMPLES: Roadmap = {
  concepts: [
    { id: 'basics', title: 'Basi', prerequisiteIds: [] },
    { id: 'sets', title: 'Insiemi', prerequisiteIds: [] },
    { id: 'joins', title: 'Join', prerequisiteIds: ['basics', 'sets'] },
  ],
  targets: [{ id: 'z1', conceptId: 'basics' }, { id: 'z2', conceptId: 'basics' }, { id: 's1', conceptId: 'sets' }, { id: 'j1', conceptId: 'joins' }],
};

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment | undefined;
let database: DatabaseConnection | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;
let directExplanationTarget: string | null = null;
let pendingDraft: { targetId: string; reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | undefined;
let roadmap: Roadmap = ROADMAP_JOINS;
/** Targets whose drafts the generator's final decision holds. */
const holdTargets = new Set<string>();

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
  request.on('end', async () => {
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
      const preparation = JSON.parse(userText(input)) as { draft?: { knowledgeTarget?: string } };
      const held = holdTargets.has(preparation.draft?.knowledgeTarget ?? '');
      output = held
        ? { decision: 'hold', rationale: 'Il risolutore non concorda.', unresolvedSubstantialIssue: true, item: preparation.draft }
        : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    } else if (input.model === 'generator') {
      // Some generators choose direct explanation unless the request requires recall.
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string; memoryMeasurement?: 'recall' };
      if (pendingDraft && preparation.targetId === pendingDraft.targetId) {
        pendingDraft.reached.resolve();
        await pendingDraft.release.promise;
      }
      name = 'submit_exercise_draft';
      output = { item: {
        itemId: preparation.itemId ?? `v07-reentry-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 'z1',
        targetRevision: preparation.targetRevision ?? '1', memoryMeasurement: preparation.memoryMeasurement ?? (preparation.targetId === directExplanationTarget ? 'none' : 'recall'), difficultyBand: 'intermediate', level: 2,
        type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${preparation.targetId} ${++generated})`, ordered: true,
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
  directExplanationTarget = null;
  holdTargets.clear();
  now = new Date('2026-11-17T10:00:00.000Z');
  environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) } });
  database = createDatabase(environment.databaseUrl);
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
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

const planTargets = (plan: ReviewPlan, projectId: string) => (plan.projects.find((project) => project.projectId === projectId)?.items ?? []).map(({ targetId }) => targetId);

/** The whole history through the public API: a fact the contract cannot read answers 503 and fails here. */
async function historyOf(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

const ofType = (events: readonly HistoryEvent[], type: string) => events.filter((event) => event.type === type);

async function memoryOf(projectId: string): Promise<unknown> {
  const lastSeq = Math.max(0, ...(await historyOf(projectId)).map(({ seq }) => seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  return ((await response.json()) as { memory: unknown }).memory;
}

async function approvedProject(topic: string, structure: Roadmap): Promise<string> {
  roadmap = structure;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
  await settledPool(projectId);
  // A second ready item per target: a review does not reuse the item a target was learned with.
  const preparations: AcceptedReceipt[] = [];
  for (const { id: targetId } of structure.targets) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 120_000 }).toBe(true);
  return projectId;
}

async function settledPool(projectId: string): Promise<void> {
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
}

async function passTarget(projectId: string, targetId: string): Promise<void> {
  // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
  await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
  const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  await client.submitExerciseAnswer(projectId, {
    commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } },
  });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  const evaluated: ExerciseView = await client.getExercise(projectId, exerciseId);
  if (evaluated.phase !== 'evaluated') throw new Error('The evaluation did not finish.');
  expect(evaluated.evidence.outcome).toBe('pass');
}

/** The preparations of a target and level, from the database the plan reads. */
async function preparationsOf(projectId: string, targetId: string): Promise<{ work_id: string; status: string; priority: string }[]> {
  return (await database!.pool.query<{ work_id: string; status: string; priority: string }>(
    `SELECT p.work_id, p.status, p.priority FROM exercise_preparations p JOIN work_items w ON w.id = p.work_id
     WHERE p.project_id = $1 AND p.target_id = $2 AND p.level = 2 ORDER BY w.accepted_at, w.accepted_seq`, [projectId, targetId],
  )).rows;
}

describe('V07: the return on earlier histories and the sampled item Exercises generates', () => {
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

  it('reads a history written before V07 and records its return only at the first access, from the last saved answer; a later return from a project archived since takes no fact in it and shows no reason', async () => {
    await start();
    const projectId = await approvedProject('Join SQL', ROADMAP_JOINS);
    await passTarget(projectId, 'z1');
    await passTarget(projectId, 'j1');
    // The plan of that day, as V04 computed it: no return (nothing due, so no version fact in the project either).
    expect((await reviewPlan()).reentry).toBeNull();
    // A history older than V06 has no study fact: its last saved answer stands for the last study activity (V06).
    const cleared = await database!.pool.connect();
    try {
      await cleared.query('BEGIN');
      await cleared.query('SET LOCAL session_replication_role = replica');
      await cleared.query("DELETE FROM project_events WHERE project_id = $1 AND event_type = 'study_activity_recorded'", [projectId]);
      await cleared.query('COMMIT');
    } finally {
      cleared.release();
    }
    const lastAnswer = (await database!.pool.query<{ event_id: string }>(
      "SELECT event_id FROM project_events WHERE project_id = $1 AND event_type = 'exercise_answer_submitted' ORDER BY seq DESC LIMIT 1", [projectId],
    )).rows[0]!.event_id;
    // V06: the saved answer stands for the activity with its own instant, and the pause is measured from it.
    expect(await client.getStudyActivity()).toMatchObject({
      lastStudyActivity: { activityId: lastAnswer, kind: 'exercise_answered', occurredAt: now.toISOString(), projectId, targetIds: ['j1'] },
      pause: { state: 'no_pause', thresholdHours: 48 },
    });
    const earlierPlanFacts = ofType(await historyOf(projectId), 'review_plan_versioned');
    for (const fact of earlierPlanFacts) expect(fact.data).not.toHaveProperty('reentryEventId');
    const memoryBefore = await memoryOf(projectId);

    // Days later the instance restarts: nothing is published for the earlier history, before or after the restart, until an access.
    await travel(10);
    const beforeAccess = await historyOf(projectId);
    expect(ofType(beforeAccess, 'review_reentry_recorded')).toEqual([]);
    expect(ofType(beforeAccess, 'review_plan_versioned')).toHaveLength(earlierPlanFacts.length);
    expect(await database!.pool.query('SELECT 1 FROM review_reentries')).toMatchObject({ rowCount: 0 });

    const plan = await reviewPlan();
    expect(plan.reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'joins', orderReason: 'Partendo da ciò che serve per Join.' });
    expect(planTargets(plan, projectId)).toEqual(['z1', 'j1']);
    await expect.poll(async () => ofType(await historyOf(projectId), 'review_reentry_recorded').length, { timeout: 60_000 }).toBe(1);
    // The whole history, earlier facts and new ones, reads through the public contract.
    const history = await historyOf(projectId);
    expect(ofType(history, 'review_reentry_recorded').map(({ data }) => data)).toEqual([expect.objectContaining({
      eventId: plan.reentry!.eventId, referenceActivityId: lastAnswer, referenceProjectId: projectId, referenceNodeId: 'joins', planVersion: plan.version,
    })]);
    expect(ofType(history, 'review_plan_versioned').filter(({ data }) => data.trigger === 'reentry').map(({ data }) => data.reentryEventId)).toEqual([plan.reentry!.eventId]);
    expect(await memoryOf(projectId)).toEqual(memoryBefore);

    // A later return, of a learner whose last study was in a project archived since (both projects archived, so the plan is empty): it
    // is recorded once for the learner, but an archived project takes no fact (R14) and explains no order.
    const archivedId = await approvedProject('Join SQL archiviato', ROADMAP_JOINS);
    await passTarget(archivedId, 'z1');
    await passTarget(archivedId, 'j1');
    await client.archiveProject(projectId, { commandId: newCommandId() });
    await client.archiveProject(archivedId, { commandId: newCommandId() });
    const factsBefore = (await database!.pool.query('SELECT event_id FROM project_events WHERE project_id = $1', [archivedId])).rows;
    const earlierReentries = (await database!.pool.query<{ id: string }>('SELECT id FROM review_reentries')).rows.map(({ id }) => id);
    const laterReentries = async () => (await database!.pool.query(
      'SELECT reference_project_id, facts_published_at IS NOT NULL AS published FROM review_reentries WHERE id <> ALL($1::uuid[])', [earlierReentries])).rows;

    await travel(10);
    const archivedPlan = await reviewPlan();
    expect(archivedPlan.reentry).toBeNull();
    expect(archivedPlan.projects).toEqual([]);
    expect(await laterReentries()).toEqual([{ reference_project_id: archivedId, published: true }]);
    await reviewPlan();
    expect(await laterReentries()).toHaveLength(1);
    expect((await database!.pool.query('SELECT event_id FROM project_events WHERE project_id = $1', [archivedId])).rows).toEqual(factsBefore);
  }, 900_000);

  it.each([true, false])('waits for ordinary work at re-entry and asks for a sample only if it cannot measure recall (ordinary recall: %s)', async (recall) => {
    await start();
    const projectId = await approvedProject('Richiamo in attesa', ROADMAP_JOINS);
    for (const target of ROADMAP_JOINS.targets) await passTarget(projectId, target.id);
    await settledPool(projectId);
    await database!.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'Ritirato dal test', target_id, target_revision, level, $2
       FROM exercise_preparations WHERE project_id = $1 AND target_id = 'z1' AND status = 'admitted' AND item_id IS NOT NULL`, [projectId, now]);
    await travel(10);
    directExplanationTarget = recall ? null : 'z1';
    const initial = (await preparationsOf(projectId, 'z1')).length;
    pendingDraft = { targetId: 'z1', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    try {
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 'z1', level: 2 });
      await pendingDraft.reached.promise;
      const waiting = await reviewPlan();
      expect(waiting.reentry).not.toBeNull();
      expect(planTargets(waiting, projectId)).not.toContain('z1');
      expect((await preparationsOf(projectId, 'z1')).slice(initial).map((row) => row.status)).toEqual(['pending']);
    } finally { pendingDraft.release.resolve(); pendingDraft = undefined; }
    await settledPool(projectId);
    await expect.poll(async () => planTargets(await reviewPlan(), projectId), { timeout: 90_000 }).toContain('z1');
    expect((await preparationsOf(projectId, 'z1')).slice(initial).map((row) => row.status)).toEqual(recall ? ['admitted'] : ['admitted', 'admitted']);
  }, 420_000);

  it('asks Exercises once for a sampled target without a ready item: the admitted item joins the plan, a hold gives no outcome and no new request', async () => {
    await start();
    const projectId = await approvedProject('Join SQL', ROADMAP_SAMPLES);
    for (const targetId of ['z1', 'z2', 's1', 'j1']) await passTarget(projectId, targetId);
    await settledPool(projectId);
    // No ready item is left for z1 (priority target of Basi) and s1 (Insiemi): retired, with no replacement queued.
    await database!.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT p.project_id, p.item_id, p.work_id, 'manual', 'Ritirato dal test', p.target_id, p.target_revision, p.level, $2
       FROM exercise_preparations p WHERE p.project_id = $1 AND p.status = 'admitted' AND p.target_id IN ('z1', 's1') AND p.item_id IS NOT NULL
       ON CONFLICT DO NOTHING`, [projectId, now],
    );
    holdTargets.add('s1');
    directExplanationTarget = 'z1';
    const before = { z1: (await preparationsOf(projectId, 'z1')).length, s1: (await preparationsOf(projectId, 's1')).length };
    const memoryBefore = await memoryOf(projectId);

    await travel(10);
    const first = await reviewPlan();
    // One recall per concept on its priority target: z2 never stands in for z1, which waits for its item.
    expect(first.reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'joins' });
    expect(planTargets(first, projectId)).toEqual(['j1']);
    await expect.poll(async () => (await preparationsOf(projectId, 'z1')).slice(before.z1).map(({ status, priority }) => [status, priority]), { timeout: 120_000 })
      .toEqual([['admitted', 'interactive']]);
    await expect.poll(async () => (await preparationsOf(projectId, 's1')).slice(before.s1).map(({ status }) => status), { timeout: 120_000 }).toEqual(['hold']);

    // The admitted item joins the same day's plan, which stays the return's; the held one is not asked again, by any access.
    const second = await reviewPlan();
    expect(second.version).toBeGreaterThan(first.version);
    expect(second.reentry?.eventId).toBe(first.reentry!.eventId);
    expect(planTargets(second, projectId)).toEqual(['z1', 'j1']);
    expect(second.reentry?.orderReason).toBe('Partendo da ciò che serve per Join.');
    await reviewPlan();
    await travel(0);
    expect((await reviewPlan()).version).toBe(second.version);
    expect((await preparationsOf(projectId, 's1')).slice(before.s1).map(({ status }) => status)).toEqual(['hold']);
    expect((await preparationsOf(projectId, 'z1')).slice(before.z1)).toHaveLength(1);
    const history = await historyOf(projectId);
    expect(ofType(history, 'review_reentry_recorded')).toHaveLength(1);
    expect(ofType(history, 'review_plan_versioned').filter(({ data }) => data.trigger === 'reentry')).toHaveLength(1);
    // Waiting, generating and holding produced no outcome: the memory is the one before the pause.
    expect(await memoryOf(projectId)).toEqual(memoryBefore);
  }, 900_000);

  it('asks Exercises only for the samples the budget lets in; a target held for review (E18) is never sampled and takes no place', async () => {
    await start();
    const projectId = await approvedProject('Join SQL', ROADMAP_SAMPLES);
    for (const targetId of ['z1', 'z2', 's1', 'j1']) await passTarget(projectId, targetId);
    await settledPool(projectId);
    // Only z2 keeps a ready item (45 s): the samples s1, z1 and j1 have none, and s1, first in the plan, is held for review.
    await database!.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT p.project_id, p.item_id, p.work_id, 'manual', 'Ritirato dal test', p.target_id, p.target_revision, p.level, $2
       FROM exercise_preparations p WHERE p.project_id = $1 AND p.status = 'admitted' AND p.target_id IN ('z1', 's1', 'j1') AND p.item_id IS NOT NULL
       ON CONFLICT DO NOTHING`, [projectId, now],
    );
    await markForReview(database!, projectId, 's1', now);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    const before = Object.fromEntries(await Promise.all(['s1', 'z1', 'j1'].map(async (id) => [id, (await preparationsOf(projectId, id)).length] as const)));

    await travel(10);
    const plan = await reviewPlan();
    expect(plan.reentry).toMatchObject({ referenceProjectId: projectId, referenceNodeId: 'joins' });
    // s1 is held for review: no item can come, so Insiemi has no sample and takes no place. z1 (Basi) fills the minute (45 s placed,
    // or its ready item if the pool refilled it); j1 would pass the budget. Only z1 may be asked of Exercises, interactively.
    await expect.poll(async () => planTargets(await reviewPlan(), projectId), { timeout: 120_000 }).toEqual(['z1']);
    // The plan asks Exercises inside the request that computes it. Once z1's request, if any, has settled, one more computation asks
    // whatever this return would still ask.
    await expect.poll(async () => (await preparationsOf(projectId, 'z1')).slice(before.z1).every(({ status }) => status !== 'pending'), { timeout: 120_000 }).toBe(true);
    await reviewPlan();
    expect((await preparationsOf(projectId, 's1')).length).toBe(before.s1);
    expect((await preparationsOf(projectId, 'j1')).slice(before.j1).filter(({ priority }) => priority === 'interactive')).toEqual([]);
    expect((await preparationsOf(projectId, 'z1')).slice(before.z1).filter(({ priority }) => priority === 'interactive').length).toBeLessThanOrEqual(1);
    const asked = (await database!.pool.query<{ target_id: string }>('SELECT target_id FROM review_reentry_preparations')).rows.map(({ target_id }) => target_id);
    expect(asked.filter((id) => id !== 'z1')).toEqual([]);
    expect((await reviewPlan()).reentry?.eventId).toBe(plan.reentry!.eventId);
  }, 900_000);
});

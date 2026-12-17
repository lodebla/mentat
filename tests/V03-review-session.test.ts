// V03: the learner's daily review plan and the review session it starts, through the public API with a controlled provider and clock.
// Harness from tests/V02-acceptance.test.ts (L2 recall completion checks, R10 patch flow) with an injected clock.
// Past plan days are read from the database: no public read of an earlier day exists.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ReviewPlanView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { applyMigrations, MIGRATION_ADVISORY_LOCK } from '../packages/db/src/migrations';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
let now = new Date('2026-02-02T08:00:00.000Z');
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;
let generated = 0;
let holdDrafts = false;
const heldDrafts: (() => void)[] = [];
/** The projection the first project published before its review, and the node the review consolidated. */
let beforeReview: { learning: unknown; conceptId: string } | null = null;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target, revision and level it is asked for; L2 items measure recall.
const itemFor = (targetId: string, targetRevision: string, level: number, sequence: number) => level === 2
  ? { itemId: `v03-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `v03-${targetId}-l${level}-${sequence}`, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
      estimatedDurationSeconds: 30, version: 1, status: 'draft' };

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

type Studied = { projectId: string; sessionId: string };
type CommandResult = { status: number; body: { refs?: Record<string, string>; conflictType?: string; factId?: string; error?: string; currentVersion?: number } & Record<string, unknown> };

describe('V03: one daily review plan for the learner and the review session it starts', () => {
  afterEach(() => {
    holdDrafts = false;
    for (const reply of heldDrafts.splice(0)) reply();
  });

  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.model === 'tutor' ? 'explain' : input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        // Two independent nodes: a review can move from one to the other.
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [
            { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'subqueries', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: [] },
          ],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subqueries', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subqueries'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (name === 'submit_exercise_draft') {
          output = { item: { ...itemFor(preparation.targetId ?? 't1', preparation.targetRevision ?? '1', preparation.level ?? 2, ++generated), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
        }
        else if (name === 'explain') output = { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        const reply = () => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        };
        if (holdDrafts && name === 'submit_exercise_draft') heldDrafts.push(reply);
        else reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    database = createDatabase(environment.databaseUrl);
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'v03-review@example.test', password: 'a-long-v03-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The owner is a tester (I01): retiring the ready items of a target is a tester action on the owner's own data.
    const self = (await client.listAccounts()).find((account) => account.email === 'v03-review@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function travel(days: number): Promise<void> {
    now = new Date(now.getTime() + days * DAY);
    await environment.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: 'v03-review@example.test', password: 'a-long-v03-password' });
  }

  async function planOf(): Promise<ReviewPlanView> {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
    expect(response.status).toBe(200);
    return await response.json() as ReviewPlanView;
  }

  async function post(path: string, body: object): Promise<CommandResult> {
    const response = await authenticatedFetch(`${environment.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as CommandResult['body'] };
  }
  const command = (projectId: string, name: string, body: object) => post(`/api/projects/${projectId}/commands/${name}`, body);
  const setDuration = (body: object) => post('/api/commands/set_review_duration', body);

  async function allEvents(projectId: string) {
    const events = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      events.push(...page.events);
      if (page.nextBefore === null) return events;
      before = page.nextBefore;
    }
  }

  async function approvedProject(topic: string): Promise<string> {
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    const projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    return projectId;
  }

  /** Answers an exercise right or wrong and waits for its evaluation. */
  async function answer(projectId: string, exerciseId: string, right: boolean): Promise<void> {
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: right ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: right ? 'easy' : 'effortful' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The exercise was not evaluated.');
  }

  /** One direct L2 recall check in the active study session. */
  async function check(projectId: string, sessionId: string, targetId: string): Promise<string> {
    // The learner already passed the target at level 1: the check is the level-2 recall item.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId, at: now });
    const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
    const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId && entry.phase === 'awaiting_answer'), 'The check was not administered.', 120_000);
    const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
    await answer(projectId, exerciseId, true);
    return exerciseId;
  }

  /** A project studied on «joins» whose targets got the given number of right recall checks. */
  async function studied(topic: string, checks: readonly (readonly [string, number])[]): Promise<Studied> {
    const projectId = await approvedProject(topic);
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true })).refs.sessionId!;
    for (const [targetId, count] of checks) for (let index = 0; index < count; index++) await check(projectId, sessionId, targetId);
    return { projectId, sessionId };
  }

  type Due = { projectId: string; targetId: string; dueAt: string; lastRecallAt: string };
  async function dueMemory(projectIds: readonly string[]): Promise<Due[]> {
    const due: Due[] = [];
    for (const projectId of projectIds) {
      for (const entry of (await client.getProject(projectId)).memory ?? []) {
        const memory = entry.memory as { targetId: string; status: string; dueAt: string | null; lastMemoryReviewAt: string | null };
        if (memory.status === 'scheduled' && Date.parse(memory.dueAt!) <= now.getTime()) {
          due.push({ projectId, targetId: memory.targetId, dueAt: memory.dueAt!, lastRecallAt: memory.lastMemoryReviewAt! });
        }
      }
    }
    // Fondamenta's order: larger lateness over the interval first, then targetId (and the project, for equal targets).
    const lateness = (entry: Due) => (now.getTime() - Date.parse(entry.dueAt)) / (Date.parse(entry.dueAt) - Date.parse(entry.lastRecallAt));
    return due.sort((left, right) => lateness(right) - lateness(left)
      || (left.targetId < right.targetId ? -1 : left.targetId > right.targetId ? 1 : left.projectId < right.projectId ? -1 : left.projectId > right.projectId ? 1 : 0));
  }
  /** The plan's grouping of an ordered queue: each project once, where its first target falls, with its targets in order. */
  function grouped(queue: readonly { projectId: string; targetId: string }[]) {
    const groups: { projectId: string; targetIds: string[] }[] = [];
    for (const { projectId, targetId } of queue) {
      const group = groups.find((entry) => entry.projectId === projectId);
      if (group) group.targetIds.push(targetId);
      else groups.push({ projectId, targetIds: [targetId] });
    }
    return groups;
  }
  const proposals = (plan: ReviewPlanView) => plan.projects.filter((project) => project.status === 'proposed')
    .map(({ projectId, items }) => ({ projectId, targetIds: items.map(({ targetId }) => targetId) }));
  const reviewRows = async (planDay: string) => (await database.pool.query(
    'SELECT id, project_id, status, items, estimated_seconds FROM reviews WHERE plan_day = $1 ORDER BY id', [planDay],
  )).rows;

  let first: Studied;
  let second: Studied;
  let third: Studied;
  let fourth: Studied;
  let secondReview: { reviewId: string; sessionId: string };

  it('plans the due recall targets of every project within one budget, in Fondamenta order, and moves no memory', async () => {
    first = await studied('Ripasso delle join', [['t1', 2], ['t2', 1]]);
    second = await studied('Ripasso bis', [['t1', 1]]);
    third = await studied('Ripasso ter', [['t2', 1]]);
    // The plan counts only ready items: every pool slot (2 targets × levels 1 and 2 × 3) has finished before the clock moves, or a slow
    // worker leaves a project's only ready item the one just served and the plan leaves that target out.
    await eventually(async () => (await database.pool.query<{ slots: number; pending: number }>(
      "SELECT count(*)::int AS slots, count(*) FILTER (WHERE status = 'pending')::int AS pending FROM exercise_preparations WHERE project_id = ANY($1::uuid[]) AND unlock_ordinal IS NOT NULL",
      [[first.projectId, second.projectId, third.projectId]])).rows[0]!, ({ slots, pending }) => slots === 36 && pending === 0, 'The pools were not ready.', 180_000);
    // Nothing is due yet: the plan is empty, within the budget, with the default of 10 minutes in UTC.
    const fresh = await planOf();
    expect(fresh).toMatchObject({ budgetSeconds: 600, timeZone: 'UTC', totalEstimatedSeconds: 0, projects: [] });

    await travel(90);
    const memoryBefore = await Promise.all([first, second, third].map(async ({ projectId }) => (await client.getProject(projectId)).memory));
    const due = await dueMemory([first.projectId, second.projectId, third.projectId]);
    expect(due).toHaveLength(4);
    const plan = await planOf();
    expect(proposals(plan)).toEqual(grouped(due));
    for (const item of plan.projects.flatMap((project) => project.items)) expect(item).toMatchObject({ reason: 'due', level: 2, estimatedDurationSeconds: 45 });
    expect(plan.totalEstimatedSeconds).toBe(180);
    expect(plan.projects.map((project) => project.estimatedSeconds)).toEqual(grouped(due).map(({ targetIds }) => targetIds.length * 45));
    // The ordinary view shows the plan only: no backlog, no lateness, no due dates.
    expect(Object.keys(plan).sort()).toEqual(['budgetSeconds', 'calculatedAt', 'distributedReviews', 'emptyReason', 'planDay', 'projects', 'quickReviewAvailable', 'quickReviewProjectId', 'reentry', 'returnPlan', 'sessions', 'timeZone', 'totalEstimatedSeconds', 'version']);
    expect(JSON.stringify(plan)).not.toMatch(/dueAt|lateness|backlog/);
    // Planning again on the same facts is the same version; planning moved no memory.
    expect((await planOf()).version).toBe(plan.version);
    expect(await Promise.all([first, second, third].map(async ({ projectId }) => (await client.getProject(projectId)).memory))).toEqual(memoryBefore);

    // One minute holds one 45-second review: the rest stays in the queue, out of the view.
    const short = { commandId: newCommandId(), minutes: 1 };
    const changed = await setDuration(short);
    expect(changed.status).toBe(200);
    const narrowed = await planOf();
    expect(narrowed).toMatchObject({ version: plan.version + 1, budgetSeconds: 60, totalEstimatedSeconds: 45 });
    expect(proposals(narrowed)).toEqual(grouped(due.slice(0, 1)));
    // The retried command is the same change: same receipt, no new version.
    expect(await setDuration(short)).toEqual(changed);
    expect((await planOf()).version).toBe(narrowed.version);
    expect((await setDuration({ ...short, minutes: 2 })).body).toMatchObject({ error: 'command_id_reused' });
    expect((await setDuration({ commandId: newCommandId(), minutes: 0 })).status).toBe(400);
    expect((await setDuration({ commandId: newCommandId(), minutes: 10 })).status).toBe(200);
    const restored = await planOf();
    expect(restored).toMatchObject({ version: narrowed.version + 1, budgetSeconds: 600, totalEstimatedSeconds: 180 });
    expect(proposals(restored)).toEqual(grouped(due));
    expect(await Promise.all([first, second, third].map(async ({ projectId }) => (await client.getProject(projectId)).memory))).toEqual(memoryBefore);
  }, 600_000);

  it('starts the review with one idempotent command, follows the plan, and closes when no eligible item fits', async () => {
    const plan = await planOf();
    const proposal = plan.projects.find((project) => project.projectId === first.projectId)!;
    const [planned, skipped] = proposal.items;
    const start = { commandId: newCommandId(), expectedPlanVersion: plan.version };
    const stalePlan = await command(first.projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version - 1 });
    expect(stalePlan).toMatchObject({ status: 409, body: { error: 'stale', currentVersion: plan.version } });
    const started = await command(first.projectId, 'start_review', start);
    expect(started.status).toBe(200);
    expect(await command(first.projectId, 'start_review', start)).toEqual(started);
    const { reviewId, sessionId, exerciseId } = started.body.refs!;
    expect(reviewId).toBe(proposal.reviewId);
    expect(sessionId).not.toBe(first.sessionId);

    // One switch: the study session is suspended, the review session works on the first planned target.
    const snapshot = await client.getProject(first.projectId);
    expect(snapshot.focus.activeSessionId).toBe(sessionId);
    expect(snapshot.focus.sessions.find((session) => session.sessionId === first.sessionId)).toMatchObject({ status: 'suspended', kind: 'study' });
    expect(snapshot.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ status: 'active', kind: 'review', nodeId: planned!.conceptId });
    expect(snapshot.review).toMatchObject({ reviewId, sessionId, status: 'started', position: 1, estimatedSeconds: 90, currentExerciseId: exerciseId, endReason: null, resumeSession: { sessionId: first.sessionId, nodeId: 'joins' } });
    expect(snapshot.review!.items.map(({ targetId, state }) => [targetId, state])).toEqual([[planned!.targetId, 'current'], [skipped!.targetId, 'pending']]);
    expect(snapshot.exercises!.find((exercise) => exercise.exerciseId === exerciseId)).toMatchObject({ sessionId, targetId: planned!.targetId, phase: 'awaiting_answer' });
    // Receipt, facts and snapshot name the same session; the plan shows the review as started.
    const events = await allEvents(first.projectId);
    expect(events.filter((event) => event.type === 'review_started')).toEqual([expect.objectContaining({ causedBy: start.commandId, sessionId, refs: expect.objectContaining({ reviewId, sessionId }) })]);
    expect(events.filter((event) => event.type === 'session_switched' && event.causedBy === start.commandId)).toHaveLength(1);
    const during = await planOf();
    expect(during.projects.find((project) => project.projectId === first.projectId)).toMatchObject({ reviewId, status: 'started', estimatedSeconds: 90 });
    expect(during.totalEstimatedSeconds).toBeLessThanOrEqual(during.budgetSeconds);

    // «Prossimo ripasso» waits for the answer.
    const early = await command(first.projectId, 'next_review', { commandId: newCommandId(), reviewId, expectedVersion: snapshot.review!.version });
    expect(early).toMatchObject({ status: 409, body: { conflictType: 'exercise_answer_required', factId: exerciseId } });
    await answer(first.projectId, exerciseId!, true);

    // The second target loses every ready item: nothing eligible fits, so the review closes instead of looping or overrunning.
    holdDrafts = true;
    const ready = (await client.getProject(first.projectId)).exercisePreparations!
      .filter((preparation) => preparation.targetId === skipped!.targetId && preparation.status === 'admitted' && preparation.itemId && !preparation.retirement);
    await client.setTesterView({ active: true });
    for (const preparation of ready) await client.retireExerciseItem(first.projectId, { commandId: newCommandId(), itemId: preparation.itemId!, note: 'Ritirato per la prova del ripasso' });
    await client.setTesterView({ active: false });
    const version = (await client.getProject(first.projectId)).review!.version;
    const next = await command(first.projectId, 'next_review', { commandId: newCommandId(), reviewId, expectedVersion: version });
    expect(next.status).toBe(200);
    const closed = await client.getProject(first.projectId);
    expect(closed.review).toMatchObject({ reviewId, sessionId, status: 'completed', endReason: 'no_item_fits', currentExerciseId: null });
    expect(closed.review!.items.map(({ targetId, state }) => [targetId, state])).toEqual([[planned!.targetId, 'verified'], [skipped!.targetId, 'not_done']]);
    const consolidated = (project: typeof closed, conceptId: string) => {
      const learning = project.learning as { projections: { concepts: { conceptId: string; consolidated: boolean }[] } };
      return learning.projections.concepts.find((concept) => concept.conceptId === conceptId)?.consolidated;
    };
    expect(consolidated(snapshot, planned!.conceptId)).toBe(false);
    expect(consolidated(closed, planned!.conceptId)).toBe(true);
    expect(consolidated(closed, skipped!.conceptId)).toBe(false);
    beforeReview = { learning: snapshot.learning, conceptId: planned!.conceptId };
    expect((await allEvents(first.projectId)).filter((event) => event.type === 'review_completed')).toHaveLength(1);
    // A command on the earlier version changes nothing.
    expect(await command(first.projectId, 'next_review', { commandId: newCommandId(), reviewId, expectedVersion: version }))
      .toMatchObject({ status: 409, body: { error: 'stale', currentVersion: closed.review!.version } });
    // The day's review is done: no reopening to chase a due date, no second session, no extra administration.
    const reopen = await command(first.projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: (await planOf()).version });
    expect(reopen).toMatchObject({ status: 409, body: { conflictType: 'review_completed', factId: reviewId } });
    const after = await client.getProject(first.projectId);
    expect(after.focus.sessions.filter((session) => session.kind === 'review')).toHaveLength(1);
    expect(after.exercises!.filter((exercise) => exercise.sessionId === sessionId)).toHaveLength(1);
    const completedPlan = await planOf();
    expect(completedPlan.projects.find((project) => project.projectId === first.projectId)).toMatchObject({ reviewId, status: 'completed' });
    expect(completedPlan.totalEstimatedSeconds).toBeLessThanOrEqual(completedPlan.budgetSeconds);
  }, 600_000);

  it('LEARNQA: after the upgrade a cached projection written before it shows the consolidation of a delayed review', async () => {
    const { learning, conceptId } = beforeReview!;
    const consolidated = async () => ((await client.getProject(first.projectId)).learning as { projections: { concepts: { conceptId: string; consolidated: boolean }[] } })
      .projections.concepts.find((concept) => concept.conceptId === conceptId)?.consolidated;
    expect(await consolidated()).toBe(true);
    // The projection of a build before LEARNQA, which did not count the delayed review, is what the cache holds when the upgrade runs.
    await database.pool.query('UPDATE project_learning_cache SET learning = $2::jsonb WHERE project_id = $1', [first.projectId, JSON.stringify(learning)]);
    expect(await consolidated()).toBe(false);
    const migration = await database.pool.connect();
    try {
      await migration.query('BEGIN');
      await migration.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK]);
      await migration.query("DELETE FROM mentat_schema_migrations WHERE name = '0138_LEARNQA_learning_cache.sql'");
      expect(await applyMigrations(migration, now)).toEqual(['0138_LEARNQA_learning_cache.sql']);
      await migration.query('COMMIT');
    } catch (error) {
      await migration.query('ROLLBACK');
      throw error;
    } finally {
      migration.release();
    }
    expect(await consolidated()).toBe(true);
  }, 120_000);

  it('leaves an unanswered study exercise only through «Non lo so», and two tabs starting together share one review session', async () => {
    await client.administerExercise(second.projectId, { commandId: newCommandId(), targetId: 't2' });
    const shown = await eventually(() => client.getProject(second.projectId), (snapshot) => (snapshot.exercises ?? []).some((exercise) => exercise.targetId === 't2' && exercise.phase === 'awaiting_answer'), 'The study exercise was not administered.');
    const openId = shown.exercises!.find((exercise) => exercise.targetId === 't2' && exercise.phase === 'awaiting_answer')!.exerciseId;
    const plan = await planOf();
    expect(plan.projects.find((project) => project.projectId === second.projectId)!.items.map(({ targetId }) => targetId)).toEqual(['t1']);

    const refused = await command(second.projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version });
    expect(refused).toMatchObject({ status: 409, body: { conflictType: 'exercise_answer_required', factId: openId } });
    expect((await client.getExercise(second.projectId, openId)).phase).toBe('awaiting_answer');

    const [left, right] = await Promise.all([0, 1].map(() => command(second.projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version, dontKnowExerciseId: openId })));
    expect([left!.status, right!.status]).toEqual([200, 200]);
    expect(left!.body.refs).toMatchObject({ reviewId: right!.body.refs!.reviewId, sessionId: right!.body.refs!.sessionId });
    const { reviewId, sessionId } = left!.body.refs!;
    secondReview = { reviewId: reviewId!, sessionId: sessionId! };
    const snapshot = await client.getProject(second.projectId);
    expect(snapshot.focus.sessions.filter((session) => session.kind === 'review')).toHaveLength(1);
    expect((await allEvents(second.projectId)).filter((event) => event.type === 'review_started')).toHaveLength(1);
    expect(await client.getExercise(second.projectId, openId)).toMatchObject({ answer: { kind: 'dont_know' } });
    const reviewExercises = snapshot.exercises!.filter((exercise) => exercise.sessionId === sessionId);
    expect(reviewExercises).toHaveLength(1);

    await answer(second.projectId, reviewExercises[0]!.exerciseId, false);
    expect((await command(second.projectId, 'next_review', { commandId: newCommandId(), reviewId, expectedVersion: (await client.getProject(second.projectId)).review!.version })).status).toBe(200);
    const done = await client.getProject(second.projectId);
    expect(done.review).toMatchObject({ reviewId, status: 'completed', endReason: 'plan_completed' });
    expect(done.review!.items.map(({ state }) => state)).toEqual(['verified']);
    // A contested outcome no longer measures: it is kept apart from the verified ones.
    await client.contestEvaluation(second.projectId, { commandId: newCommandId(), exerciseId: reviewExercises[0]!.exerciseId });
    await eventually(() => client.getProject(second.projectId), (current) => current.review?.items[0]?.state === 'not_measured', 'The contested review was still counted as verified.');

    // «Riprendi la sessione su Join»: the study session comes back; the review keeps its id and state.
    const resumed = await client.activateSession(second.projectId, { commandId: newCommandId(), expectedActivationVersion: done.focus.activationVersion, nodeId: 'joins', sessionId: second.sessionId });
    expect(resumed.refs.sessionId).toBe(second.sessionId);
    expect((await client.getProject(second.projectId)).review).toMatchObject({ reviewId, sessionId, status: 'completed' });
  }, 600_000);

  it('versions replace only the proposals not started, never an earlier day, and leave out archived projects and engaged targets', async () => {
    const plan = await planOf();
    const proposed = plan.projects.find((project) => project.projectId === third.projectId)!;
    expect(proposed.status).toBe('proposed');
    const startedOrDone = plan.projects.filter((project) => project.status !== 'proposed');
    expect(startedOrDone.map(({ projectId, status }) => [projectId, status]).sort()).toEqual([[first.projectId, 'completed'], [second.projectId, 'completed']].sort());

    expect((await setDuration({ commandId: newCommandId(), minutes: 9 })).status).toBe(200);
    const replanned = await planOf();
    expect(replanned).toMatchObject({ version: plan.version + 1, budgetSeconds: 540 });
    expect(replanned.totalEstimatedSeconds).toBeLessThanOrEqual(540);
    for (const kept of startedOrDone) expect(replanned.projects.find((project) => project.projectId === kept.projectId)).toEqual(kept);
    const replacement = replanned.projects.find((project) => project.projectId === third.projectId)!;
    expect(replacement).toMatchObject({ status: 'proposed', items: proposed.items });
    expect(replacement.reviewId).not.toBe(proposed.reviewId);

    const earlierDay = await reviewRows(plan.planDay);
    expect(earlierDay.find((row) => row.id === proposed.reviewId)).toMatchObject({ status: 'superseded' });
    expect(earlierDay.find((row) => row.id === replacement.reviewId)).toMatchObject({ status: 'proposed' });
    await travel(1);
    const tomorrow = await planOf();
    expect(tomorrow.planDay).not.toBe(plan.planDay);
    expect(tomorrow.version).toBeGreaterThan(replanned.version);
    // The new day plans afresh: yesterday's proposal that nobody started stays as it was, never superseded or rewritten.
    expect(await reviewRows(plan.planDay)).toEqual(earlierDay);
    expect(tomorrow.projects.find((project) => project.projectId === third.projectId)).toMatchObject({ status: 'proposed', items: proposed.items });

    // An archived project leaves the plan.
    await client.archiveProject(third.projectId, { commandId: newCommandId() });
    expect((await planOf()).projects.map(({ projectId }) => projectId)).not.toContain(third.projectId);

    // A target engaged in an exercise is not proposed while the exercise is open.
    const secondPlanned = (await planOf()).projects.find((project) => project.projectId === second.projectId);
    expect(secondPlanned?.items.map(({ targetId }) => targetId)).toContain('t1');
    await client.administerExercise(second.projectId, { commandId: newCommandId(), targetId: 't1' });
    await eventually(() => client.getProject(second.projectId), (snapshot) => (snapshot.exercises ?? []).some((exercise) => exercise.targetId === 't1' && exercise.phase === 'awaiting_answer'), 'The study exercise was not administered.');
    expect((await planOf()).projects.find((project) => project.projectId === second.projectId)?.items.map(({ targetId }) => targetId) ?? []).not.toContain('t1');
  }, 600_000);

  it('proposes a target to reconfirm, without a due date, before every due one', async () => {
    fourth = await studied('Ripasso da riconfermare', [['t1', 1]]);
    const before = await client.getProject(fourth.projectId);
    nextPatch = { operations: [{ type: 'update_target', targetId: 't1', change: { kind: 'same_objective', statement: 'Spiegare una LEFT JOIN e i suoi NULL', requiredLevel: 2 } }] };
    await client.requestRoadmapPatch(fourth.projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Precisa l’obiettivo sulle join' });
    const patch = await eventually(() => client.getProject(fourth.projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'Patch was not proposed.');
    const confirmed = await post(`/api/projects/${fourth.projectId}/commands/confirm_roadmap_patch`, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
    expect(confirmed.status).toBe(200);
    const patched = await eventually(() => client.getProject(fourth.projectId), (snapshot) => snapshot.roadmap!.version > before.roadmap!.version, 'Patch was not applied.');
    const revision = patched.roadmap!.proposal!.targets.find((target) => target.id === 't1')!.revision;
    await client.prepareExercise(fourth.projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(fourth.projectId), (snapshot) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === 't1' && entry.targetRevision === revision && entry.level === 2 && entry.status === 'admitted'), 'No item for the new revision.');

    const plan = await planOf();
    expect(plan.projects[0]).toMatchObject({ projectId: fourth.projectId, status: 'proposed' });
    expect(plan.projects[0]!.items[0]).toMatchObject({ targetId: 't1', targetRevision: revision, reason: 'needs_verification', level: 2 });
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);
  }, 600_000);

  it('erasing a review session takes its review along; erasing the session it interrupted, or a project, leaves no copy in reviews and plans', async () => {
    // The facts of a review session (the budget reservation is a fact of the learner's budget: it stays, annotated).
    const reviewFacts = (events: { type: string }[]) => events.filter((event) => ['review_started', 'review_advanced', 'review_completed'].includes(event.type));
    // The study session the first review interrupted: the review no longer offers it, in the snapshot or in its facts.
    expect(await environment.runCli(['erase', '--session', first.sessionId])).toBe('Session erased.');
    expect((await client.getProject(first.projectId)).review).toMatchObject({ resumeSession: null });
    expect(JSON.stringify(reviewFacts(await allEvents(first.projectId)))).not.toContain(first.sessionId);

    // The review session itself: its review goes with it, its facts are redacted.
    expect(await environment.runCli(['erase', '--session', secondReview.sessionId])).toBe('Session erased.');
    expect((await database.pool.query('SELECT 1 FROM reviews WHERE id = $1', [secondReview.reviewId])).rowCount).toBe(0);
    expect((await client.getProject(second.projectId)).review).toBeUndefined();
    const secondFacts = await allEvents(second.projectId);
    expect(reviewFacts(secondFacts)).toEqual([]);
    expect(JSON.stringify(secondFacts)).not.toContain(secondReview.reviewId);

    // An erased project leaves the need that every plan version kept for the metrics.
    const needOf = async (projectId: string) => Number((await database.pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM review_plans WHERE need::text LIKE $1', [`%${projectId}%`],
    )).rows[0]!.count);
    expect(await needOf(fourth.projectId)).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--project', fourth.projectId])).toBe('Project erased.');
    expect(await needOf(fourth.projectId)).toBe(0);
    expect((await database.pool.query('SELECT 1 FROM reviews WHERE project_id = $1', [fourth.projectId])).rowCount).toBe(0);
    expect(JSON.stringify(await planOf())).not.toContain(fourth.projectId);
  }, 600_000);
});

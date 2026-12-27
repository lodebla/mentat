// FIXV03: the corrections of the V03 review (/workspace/mentat-shared/reviews/V03-review.md), one test per finding. Each test drives the
// public API; where the defect is an interleaving that no request can be paused at (findings 4 and 5), it calls the database function the
// route calls with the clock the late request read, or pauses that function between two reads. Harness of tests/V03-review-session.test.ts:
// controlled provider and fixed injected clock. Findings 10-12 are the browser's: apps/web/app/*.test.ts and tests/e2e/FIXV03-review.spec.ts.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectSessionFocus, ProjectSnapshot, ReviewPlanView, ReviewSessionView } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import {
  createDatabase, ensureReviewPlan, eraseTargetedObject, readReviewPlanView, setReviewDuration, startReview, type DatabaseConnection,
} from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
const now = new Date('2026-02-02T08:00:00.000Z');
const today = '2026-02-02';
const yesterday = '2026-02-01';
const settings = { defaultBudgetSeconds: 600 };
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let accountId = '';
let cookie = '';
const performanceId = crypto.randomUUID();
let nextPatch: unknown = null;
let generated = 0;
// While set, the generator refuses every draft: no item is admitted, so a pool stays as the test left it.
let refuseDrafts = false;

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
  ? { itemId: `fixv03-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
      estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `fixv03-${targetId}-l${level}-${sequence}`, knowledgeTarget: targetId, targetRevision, memoryMeasurement: 'none', difficultyBand: 'intermediate',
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

type CommandResult = { status: number; body: { refs?: Record<string, string>; conflictType?: string; factId?: string; error?: string } & Record<string, unknown> };

describe('FIXV03: the corrections of the V03 review', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        if (refuseDrafts && name === 'submit_exercise_draft') {
          response.writeHead(500, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'Drafts refused by the test.' } }));
          return;
        }
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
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
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    database = createDatabase(environment.databaseUrl);
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixv03@example.test', password: 'a-long-fixv03-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    accountId = (await client.listAccounts()).find((account) => account.email === 'fixv03@example.test')!.accountId;
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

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
  const proposals = (plan: ReviewPlanView) => plan.projects.filter((project) => project.status === 'proposed')
    .map(({ projectId, items }) => ({ projectId, targetIds: items.map(({ targetId }) => targetId) }));
  const reviewRows = async (planDay: string) => (await database.pool.query(
    'SELECT id, project_id, status, items, estimated_seconds FROM reviews WHERE plan_day = $1 ORDER BY id', [planDay],
  )).rows;
  const admitted = (snapshot: ProjectSnapshot, targetId: string, revision = '1') => (snapshot.exercisePreparations ?? [])
    .filter((entry) => entry.targetId === targetId && entry.targetRevision === revision && entry.level === 2 && entry.status === 'admitted').length;
  // Every test leaves the plan to the next one: one learner, one plan for all of their projects.
  const archive = (projectId: string) => client.archiveProject(projectId, { commandId: newCommandId() });

  async function allEvents(projectId: string) {
    const events = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      events.push(...page.events);
      if (page.nextBefore === null) return events;
      before = page.nextBefore;
    }
  }

  /** The event types the project stream sends first when it replays the facts after `after`. */
  async function replayed(projectId: string, after: number): Promise<string[]> {
    const controller = new AbortController();
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${after}`, { signal: controller.signal });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        text += decoder.decode(value, { stream: true });
        const types = [...text.matchAll(/^event: (\S+)\n/gm)].map((match) => match[1]!);
        if (types.length > 0) return types;
      }
    } finally {
      controller.abort();
    }
    throw new Error(`The stream ended without an event: ${text}`);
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

  /** Answers an exercise right, closes its difficulty and waits for its evaluation. */
  async function answer(projectId: string, exerciseId: string): Promise<void> {
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The exercise was not evaluated.');
  }

  /** One direct L2 recall check in the active study session. The code chooses the level: a target with no pass gets an L1 item first, answered right. */
  async function check(projectId: string, sessionId: string, targetId: string): Promise<string> {
    for (;;) {
      const known = new Set(((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId));
      await client.administerExercise(projectId, { commandId: newCommandId(), targetId });
      const shown = await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId && entry.phase === 'awaiting_answer'), 'The check was not administered.', 120_000);
      const exerciseId = shown.exercises!.find((entry) => !known.has(entry.exerciseId) && entry.sessionId === sessionId)!.exerciseId;
      if ((await client.getExercise(projectId, exerciseId)).item?.type !== 'multiple_choice') {
        await answer(projectId, exerciseId);
        return exerciseId;
      }
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'The exercise was not evaluated.');
    }
  }

  /** `itemsPerTarget` ready recall items per target, then a study session on «joins» with one right recall check per target, in order. */
  async function studiedProject(topic: string, targets: readonly string[], itemsPerTarget: number): Promise<{ projectId: string; sessionId: string }> {
    const projectId = await approvedProject(topic);
    for (const targetId of targets) for (let index = 0; index < itemsPerTarget; index++) await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => targets.every((targetId) => admitted(snapshot, targetId) >= itemsPerTarget), 'The pool was not prepared.');
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    for (const targetId of targets) await check(projectId, sessionId, targetId);
    return { projectId, sessionId };
  }

  /** Moves the recall schedules of the targets back: due `daysLate` days before now, one day after their last recall. */
  async function makeDue(projectId: string, targetIds: readonly string[], daysLate: number): Promise<void> {
    const dueAt = new Date(now.getTime() - daysLate * DAY);
    const moved = await database.pool.query(
      `UPDATE target_memory_states SET memory = jsonb_set(jsonb_set(memory, '{dueAt}', to_jsonb($3::text)), '{lastMemoryReviewAt}', to_jsonb($4::text))
       WHERE project_id = $1 AND target_id = ANY($2::text[]) AND memory->>'status' = 'scheduled'`,
      [projectId, targetIds, dueAt.toISOString(), new Date(dueAt.getTime() - DAY).toISOString()],
    );
    expect(moved.rowCount).toBe(targetIds.length);
  }

  /** A project whose two targets are due for a review, each with a ready recall item that Exercises can administer. */
  async function dueProject(topic: string, daysLate = 0): Promise<{ projectId: string; sessionId: string }> {
    const studied = await studiedProject(topic, ['t1', 't2'], 2);
    await makeDue(studied.projectId, ['t1', 't2'], daysLate);
    return studied;
  }

  async function startedReview(projectId: string): Promise<ReviewSessionView> {
    const plan = await planOf();
    expect(proposals(plan)).toEqual([{ projectId, targetIds: ['t1', 't2'] }]);
    expect((await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version })).status).toBe(200);
    return (await client.getProject(projectId)).review!;
  }

  const nextReview = async (projectId: string, reviewId: string) => command(projectId, 'next_review', {
    commandId: newCommandId(), reviewId, expectedVersion: (await client.getProject(projectId)).review!.version,
  });

  it('1 — reads the session facts stored before V03, whose sessions have no kind, in the history and in the stream replay', async () => {
    const projectId = await approvedProject('Storico senza tipo di sessione');
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.setSearchExclusion(projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    // The payloads as the first parent stored them: neither the switch nor the snapshot copies name the kind of a session.
    const strip = (path: string) => database.pool.query(
      `UPDATE project_events SET data = jsonb_set(data, $2::text[], (
         SELECT jsonb_agg(entry.value - 'kind' ORDER BY entry.ordinality) FROM jsonb_array_elements(data #> $2::text[]) WITH ORDINALITY AS entry(value, ordinality)))
       WHERE project_id = $1 AND jsonb_typeof(data #> $2::text[]) = 'array' AND jsonb_array_length(data #> $2::text[]) > 0`,
      [projectId, path],
    );
    expect((await strip('{sessions}')).rowCount).toBeGreaterThan(0);
    expect((await strip('{focus,sessions}')).rowCount).toBeGreaterThan(0);

    const events = await allEvents(projectId);
    const switched = events.find((event) => event.type === 'session_switched')!;
    expect((switched.data as ProjectSessionFocus).sessions.map((session) => session.kind)).toEqual(['study']);
    const excluded = events.find((event) => event.type === 'project_search_exclusion_changed')!;
    expect((excluded.data as ProjectSnapshot).focus.sessions.map((session) => session.kind)).toEqual(['study']);
    expect((await replayed(projectId, switched.seq - 1))[0]).toBe('session_switched');
    await archive(projectId);
  }, 300_000);

  it('6 — the plan spends no budget on a target whose only ready item is the one Exercises will not administer again', async () => {
    // Before any review reserves time: the day's budget is the minute chosen here.
    expect((await setDuration({ commandId: newCommandId(), minutes: 1 })).status).toBe(200);
    // X, later: t1 checked once. Y: t1 has a ready item that is not the last exercise (t2 was checked after it).
    const x = await studiedProject('Solo l’ultimo esercizio', ['t1'], 0);
    await makeDue(x.projectId, ['t1'], 5);
    const y = await studiedProject('Un esercizio pronto', ['t1', 't2'], 0);
    await makeDue(y.projectId, ['t1'], 1);
    try {
      // Exercises refills X's pool after the check. Once it settles no new item is generated, and every other ready item of X is retired:
      // the only ready recall item of t1 is the project's last exercise, which the selection never repeats.
      for (const projectId of [x.projectId, y.projectId]) {
        await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercisePreparations ?? []).every(({ status }) => status !== 'pending'), 'The pool did not settle.');
      }
      refuseDrafts = true;
      await client.updateAccount(accountId, { testerViewEnabled: true });
      await client.setTesterView({ active: true });
      const lastOfX = (await database.pool.query<{ item_id: string }>(
        "SELECT a.item->>'itemId' AS item_id FROM exercise_administrations a WHERE a.project_id = $1 ORDER BY a.shown_at DESC LIMIT 1", [x.projectId])).rows[0]!.item_id;
      const others = ((await client.getProject(x.projectId)).exercisePreparations ?? [])
        .filter((entry) => entry.status === 'admitted' && entry.itemId && entry.itemId !== lastOfX && !entry.retirement);
      for (const entry of others) await client.retireExerciseItem(x.projectId, { commandId: newCommandId(), itemId: entry.itemId!, note: 'Ritirato: resta solo l’ultimo esercizio' });
      await client.setTesterView({ active: false });
      // The premise, read where the plan reads it: X's ready items of t1 are exactly the item of its last administration.
      const readyOfX = await database.pool.query<{ item_id: string }>(
        `SELECT p.final_item->>'itemId' AS item_id FROM exercise_preparations p
         WHERE p.project_id = $1 AND p.status = 'admitted' AND p.final_item->>'knowledgeTarget' = 't1'
           AND NOT EXISTS (SELECT 1 FROM exercise_item_retirements r WHERE r.project_id = p.project_id AND r.item_id = p.item_id)`, [x.projectId]);
      expect(readyOfX.rows).toEqual([{ item_id: lastOfX }]);

      expect(proposals(await planOf())).toEqual([{ projectId: y.projectId, targetIds: ['t1'] }]);
    } finally {
      refuseDrafts = false;
      expect((await setDuration({ commandId: newCommandId(), minutes: 60 })).status).toBe(200);
      await archive(x.projectId);
      await archive(y.projectId);
    }
  }, 300_000);

  it('9 — one commandId is one command of the learner across set_review_duration and the project commands, in both orders and concurrently', async () => {
    const { projectId } = await dueProject('Identità del comando');
    const durationFirst = newCommandId();
    expect((await setDuration({ commandId: durationFirst, minutes: 60 })).status).toBe(200);
    expect(await command(projectId, 'start_review', { commandId: durationFirst, expectedPlanVersion: (await planOf()).version }))
      .toMatchObject({ status: 409, body: { error: 'command_id_reused' } });
    expect((await client.getProject(projectId)).review).toBeUndefined();

    const shared = newCommandId();
    const plan = await planOf();
    const outcomes = await Promise.all([
      setDuration({ commandId: shared, minutes: 60 }),
      command(projectId, 'start_review', { commandId: shared, expectedPlanVersion: plan.version }),
    ]);
    expect(outcomes.filter((outcome) => outcome.status === 200)).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome.status === 409 && outcome.body.error === 'command_id_reused')).toHaveLength(1);

    const startFirst = newCommandId();
    expect((await command(projectId, 'start_review', { commandId: startFirst, expectedPlanVersion: (await planOf()).version })).status).toBe(200);
    expect(await setDuration({ commandId: startFirst, minutes: 60 })).toMatchObject({ status: 409, body: { error: 'command_id_reused' } });
    await archive(projectId);
  }, 300_000);

  it('5 — the plan view reads its version and that version’s proposals together, while a new duration publishes the next version', async () => {
    const { projectId } = await dueProject('Lettura coerente del piano');
    const before = await planOf();
    expect(proposals(before)).toEqual([{ projectId, targetIds: ['t1', 't2'] }]);
    // Right after the plan row is read, a duration change commits version N+1 and supersedes the proposals of N.
    let published: number | null = null;
    const pausing = <T extends object>(target: T): T => new Proxy(target, {
      get(object, key) {
        const value = Reflect.get(object, key) as unknown;
        if (typeof value !== 'function') return value;
        if (key === 'connect') return async () => pausing(await (value as () => Promise<object>).call(object));
        if (key !== 'query') return (value as (...input: unknown[]) => unknown).bind(object);
        return async (...input: unknown[]) => {
          const result = await (value as (...query: unknown[]) => Promise<unknown>).apply(object, input);
          if (published === null && typeof input[0] === 'string' && input[0].includes('FROM review_plans')) {
            const outcome = await setReviewDuration(database.pool, { accountId, commandId: newCommandId(), minutes: 59, now, settings });
            published = outcome.kind === 'completed' ? outcome.receipt.planVersion : -1;
          }
          return result;
        };
      },
    });
    const view = await readReviewPlanView(pausing(database.pool), accountId, now) as unknown as ReviewPlanView;
    expect(published).toBe(before.version + 1);
    // Whichever version it shows, it shows that version's proposal.
    expect(proposals(view)).toEqual([{ projectId, targetIds: ['t1', 't2'] }]);
    await archive(projectId);
  }, 300_000);

  it('4 — a plan request that read the clock yesterday does not publish yesterday after today, and a late start uses the published day', async () => {
    const { projectId } = await dueProject('Piano di ieri', 2);
    const late = new Date(now.getTime() - DAY);
    // Today's plan is the published one (earlier tests read it already): whatever yesterday holds stays as it is.
    const current = await planOf();
    expect(current.planDay).toBe(today);
    expect(proposals(current)).toEqual([{ projectId, targetIds: ['t1', 't2'] }]);
    const yesterdayRows = await reviewRows(yesterday);

    // The request of yesterday gets the learner's plan lock only now.
    expect(await ensureReviewPlan(database.pool, { accountId, now: late, settings })).toBe(current.version);
    expect(await reviewRows(yesterday)).toEqual(yesterdayRows);
    expect(await planOf()).toEqual(current);

    // A start that read the clock yesterday starts today's proposal, on today's budget.
    const outcome = await startReview(database.pool, { accountId, projectId, commandId: newCommandId(), expectedPlanVersion: current.version, now: late, settings });
    expect(outcome.kind).toBe('completed');
    expect((await database.pool.query("SELECT plan_day::text AS plan_day FROM reviews WHERE project_id = $1 AND status = 'started'", [projectId])).rows).toEqual([{ plan_day: today }]);
    expect((await database.pool.query<{ budget_day: string }>('SELECT budget_day::text AS budget_day FROM learner_review_budgets WHERE account_id = $1', [accountId])).rows
      .map((row) => row.budget_day)).not.toContain(yesterday);
    await archive(projectId);
  }, 300_000);

  it('2 — erasing a session leaves no copy of its review, or of the review’s way back to it, in the stored project snapshots', async () => {
    const { projectId, sessionId: studySessionId } = await dueProject('Cancellazione della review');
    const review = await startedReview(projectId);
    expect(review.resumeSession).toEqual({ sessionId: studySessionId, nodeId: 'joins' });
    // A snapshot fact stored during the review copies it: the search exclusion keeps the whole project snapshot.
    await client.setSearchExclusion(projectId, { commandId: newCommandId(), excludeFromOtherProjectsSearch: true });
    const copies = (await allEvents(projectId)).filter((event) => event.type === 'project_search_exclusion_changed');
    expect(copies.map((event) => (event.data as ProjectSnapshot).review?.resumeSession?.sessionId)).toEqual([studySessionId]);

    // Two states that depend on the timing of the pool: a snapshot stored while a trial of the study chat was being prepared, and a review
    // exercise prepared from what the learner had answered in that chat.
    const booked = await database.pool.query(`UPDATE project_events SET data = jsonb_set(data, '{exercisePreparations,0,pendingSessionId}', to_jsonb($2::text))
      WHERE project_id = $1 AND event_type = 'project_search_exclusion_changed' AND jsonb_array_length(data->'exercisePreparations') > 0`, [projectId, studySessionId]);
    expect(booked.rowCount).toBe(1);
    const derived = await database.pool.query(`UPDATE exercise_preparations p SET provenance = jsonb_set(COALESCE(p.provenance, '{}'), '{seenExerciseIds}',
        (SELECT jsonb_agg(a.id) FROM exercise_administrations a WHERE a.session_id = $2))
      WHERE p.project_id = $1 AND p.item_id = (SELECT a.item->>'itemId' FROM exercise_administrations a WHERE a.id = $3)
        AND EXISTS (SELECT 1 FROM exercise_administrations a WHERE a.session_id = $2)`, [projectId, studySessionId, review.currentExerciseId]);
    expect(derived.rowCount).toBe(1);

    expect(await eraseTargetedObject(database.pool, { objectType: 'session', objectId: studySessionId, now })).toBe('erased');
    expect.soft(JSON.stringify(await allEvents(projectId))).not.toContain(studySessionId);

    expect(await eraseTargetedObject(database.pool, { objectType: 'session', objectId: review.sessionId, now })).toBe('erased');
    const history = JSON.stringify(await allEvents(projectId));
    expect(history).not.toContain(review.sessionId);
    expect(history).not.toContain(review.reviewId);
    await archive(projectId);
  }, 300_000);

  it('3 — erasing a review session also redacts the receipt of a second tab that started the same review', async () => {
    const { projectId } = await dueProject('Ricevute di due schede');
    const plan = await planOf();
    const first = { commandId: newCommandId(), expectedPlanVersion: plan.version };
    const second = { commandId: newCommandId(), expectedPlanVersion: plan.version };
    const left = await command(projectId, 'start_review', first);
    const right = await command(projectId, 'start_review', second);
    expect([left.status, right.status]).toEqual([200, 200]);
    const { reviewId, sessionId } = left.body.refs as { reviewId: string; sessionId: string };
    expect(right.body.refs).toMatchObject({ reviewId, sessionId });

    expect(await eraseTargetedObject(database.pool, { objectType: 'session', objectId: sessionId, now })).toBe('erased');
    const retries = [await command(projectId, 'start_review', first), await command(projectId, 'start_review', second)];
    // Both retries end alike, and neither names what was erased.
    expect(retries[1]!.status).toBe(retries[0]!.status);
    for (const retry of retries) {
      expect(JSON.stringify(retry.body)).not.toContain(sessionId);
      expect(JSON.stringify(retry.body)).not.toContain(reviewId);
    }
    await archive(projectId);
  }, 300_000);

  it('7 — the review administers the planned revision, and leaves undone an item whose revision changed after the start', async () => {
    const { projectId } = await dueProject('Revisione pianificata');
    const review = await startedReview(projectId);
    expect(review.items.map((item) => [item.targetId, item.targetRevision])).toEqual([['t1', '1'], ['t2', '1']]);
    // While the review is on t1, t2 gets a same_objective revision and a ready item of it.
    const before = await client.getProject(projectId);
    nextPatch = { operations: [{ type: 'update_target', targetId: 't2', change: { kind: 'same_objective', statement: 'Spiegare una sottoquery correlata', requiredLevel: 2 } }] };
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Precisa l’obiettivo sulle sottoquery' });
    const patch = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'Patch was not proposed.');
    const confirmed = await post(`/api/projects/${projectId}/commands/confirm_roadmap_patch`, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
    expect(confirmed.status).toBe(200);
    const patched = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap!.version > before.roadmap!.version, 'Patch was not applied.');
    const revision = patched.roadmap!.proposal!.targets.find((target) => target.id === 't2')!.revision;
    expect(revision).not.toBe('1');
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => admitted(snapshot, 't2', revision) > 0, 'No item for the new revision.');

    await answer(projectId, review.currentExerciseId!);
    expect((await nextReview(projectId, review.reviewId)).status).toBe(200);
    const after = await client.getProject(projectId);
    expect(after.review).toMatchObject({ reviewId: review.reviewId, status: 'completed', endReason: 'no_item_fits' });
    expect(after.review!.items[1]).toMatchObject({ targetId: 't2', targetRevision: '1', state: 'not_done', exerciseId: null });
    expect((after.exercises ?? []).filter((exercise) => exercise.sessionId === review.sessionId).map((exercise) => exercise.targetId)).toEqual(['t1']);
    await archive(projectId);
  }, 300_000);

  it('8 — «Prossimo ripasso» checks the exercise of the current position, whatever instant it was shown at', async () => {
    const { projectId } = await dueProject('Posizione corrente');
    const review = await startedReview(projectId);
    const first = review.currentExerciseId!;
    await answer(projectId, first);
    expect((await nextReview(projectId, review.reviewId)).status).toBe(200);
    const second = (await client.getProject(projectId)).review!;
    expect(second).toMatchObject({ status: 'started', position: 2 });
    expect(second.currentExerciseId).not.toBe(first);
    // The first exercise ends up later in time than the open second one, as two exercises shown at the same instant may. The shown instant
    // is immutable for the application: the test moves it with the triggers of its own transaction off.
    const moving = await database.pool.connect();
    try {
      await moving.query('BEGIN');
      await moving.query('SET LOCAL session_replication_role = replica');
      await moving.query("UPDATE exercise_administrations SET shown_at = shown_at + interval '1 second' WHERE id = $1", [first]);
      await moving.query('COMMIT');
    } finally {
      moving.release();
    }

    expect(await command(projectId, 'next_review', { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: second.version }))
      .toMatchObject({ status: 409, body: { conflictType: 'exercise_answer_required', factId: second.currentExerciseId } });
    expect((await client.getProject(projectId)).review).toMatchObject({ status: 'started', position: 2, version: second.version });
    await archive(projectId);
  }, 300_000);

  it('13 — reopening the review from another study session offers that session back', async () => {
    const { projectId, sessionId: firstStudy } = await dueProject('Ritorno all’ultima sessione');
    const review = await startedReview(projectId);
    expect(review.resumeSession).toEqual({ sessionId: firstStudy, nodeId: 'joins' });
    await answer(projectId, review.currentExerciseId!);
    const secondStudy = (await client.activateSession(projectId, {
      commandId: newCommandId(), expectedActivationVersion: (await client.getProject(projectId)).focus.activationVersion, nodeId: 'subqueries',
    })).refs.sessionId!;
    expect(secondStudy).not.toBe(firstStudy);

    const reopened = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: (await planOf()).version });
    expect(reopened).toMatchObject({ status: 200, body: { refs: { reviewId: review.reviewId, sessionId: review.sessionId, previousSessionId: secondStudy } } });
    expect((await client.getProject(projectId)).review).toMatchObject({ reviewId: review.reviewId, resumeSession: { sessionId: secondStudy, nodeId: 'subqueries' } });
    await archive(projectId);
  }, 300_000);
});

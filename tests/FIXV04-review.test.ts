// FIXV04: the corrections of the V04 review (reviews/V04-review.md) through the public API, with the V04 acceptance harness: a controlled
// provider, an injected clock and three L2 recall targets made due by studying them and moving the clock. The database is read and
// written only where the review asks for a state the API cannot produce: a fact recorded before V04 (finding 1) and a plan version
// committed by a process that stopped before appending its fact (finding 5). FIX2V04 adds the plan history the publication migrations
// meet and the reminder of a review a quick session holds.
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { claimReminder, createDatabase, setReminderPreferences, type DatabaseConnection } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import type { ProjectEvent, ReviewPlanView } from '../packages/contract/src/index';
import { projectEventFromRow } from '../apps/web/src/lib/project-events';

const DAY = 86_400_000;
const TARGET_IDS = ['t1', 't2', 't3'];
const performanceId = crypto.randomUUID();
const EMAIL = 'fixv04@example.test';
const PASSWORD = 'a-long-fixv04-password';

let now = new Date('2026-03-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let database: DatabaseConnection | undefined;
let provider: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
// The estimate of the items the generator writes from now on.
let durationSeconds = 60;
let holdDrafts = false;
const heldDrafts: (() => void)[] = [];
let generated = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type CommandReply = { outcome?: string; message?: string; refs?: Record<string, string>; targetIds?: string[]; error?: string };

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    const name = input.model === 'tutor' ? 'explain' : input.tools[0]!.function.name;
    const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; targetRevision?: string; draft?: object }
      : {};
    let output: unknown;
    if (name === 'propose_roadmap') {
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (name === 'explain') {
      output = { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } };
    } else if (name === 'submit_exercise_draft') {
      output = {
        item: {
          itemId: `fixv04-${preparation.targetId ?? 't1'}-${++generated}`, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1',
          memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'completion', prompt: `Quale join conserva le righe a sinistra? (${generated})`,
          ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: durationSeconds, version: 1, status: 'draft',
        },
      };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    }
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

describe('FIXV04: review facts stay readable and public, offers have no effect before they start, modes keep their targets', () => {
  beforeAll(async () => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(async () => {
    cookie = '';
    now = new Date('2026-03-02T03:04:05.000Z');
    durationSeconds = 60;
    // The days travelled make recalls due; they are not a return after a pause (V07), so this instance's pause is beyond them.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, limits: { significantPauseHours: 24 * 3650 } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterEach(async () => {
    holdDrafts = false;
    for (const reply of heldDrafts.splice(0)) reply();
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

  async function approvedProject(topic: string): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const works: (string | undefined)[] = [];
    for (const targetId of TARGET_IDS) works.push((await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 })).workId);
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return works.every((workId) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 90_000 }).toBe(true);
    return projectId;
  }

  /** Answers the exercise right, closes its difficulty and waits for the evaluation. */
  async function answer(projectId: string, exerciseId: string): Promise<void> {
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  }

  /** One right recall of every target in a study session: thirty days later all three are due. */
  async function studied(projectId: string): Promise<void> {
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    for (const targetId of TARGET_IDS) {
      const administered = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
      const exerciseId = administered.refs.exerciseId!;
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await answer(projectId, exerciseId);
    }
  }

  async function travel(days: number): Promise<void> {
    now = new Date(now.getTime() + days * DAY);
    await environment!.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: EMAIL, password: PASSWORD });
  }

  async function planOf(): Promise<ReviewPlanView> {
    const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
    expect(response.status).toBe(200);
    return await response.json() as ReviewPlanView;
  }

  async function command(projectId: string, name: string, body: object): Promise<{ status: number; body: CommandReply }> {
    const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/commands/${name}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as CommandReply };
  }

  async function eventsOf(projectId: string): Promise<ProjectEvent[]> {
    const events: ProjectEvent[] = [];
    for (let before: number | undefined; ;) {
      const page = await client.getProjectEventHistory(projectId, before, 100);
      events.push(...page.events);
      if (page.nextBefore === null) return events;
      before = page.nextBefore;
    }
  }

  /** The stream from `after`, read until the event named `until` or a control event that ends the replay. */
  async function streamFrom(projectId: string, after: number, until: string): Promise<string> {
    const controller = new AbortController();
    const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/events?after=${after}`, { signal: controller.signal });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let transcript = '';
    // The stream never ends by itself: a deadline turns a missing event into a failure with the transcript.
    const deadline = setTimeout(() => controller.abort(), 15_000);
    try {
      while (!transcript.includes(`event: ${until}\n`) && !/event: (resync|client_outdated|closed)\n/.test(transcript)) {
        const next = await reader.read();
        if (next.done) break;
        transcript += decoder.decode(next.value, { stream: true });
      }
    } catch (error) {
      throw new Error(`No ${until} in the stream (${String(error)}): ${transcript}`);
    } finally {
      clearTimeout(deadline);
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
    return transcript;
  }

  /** The project's exercises shown since `since`, in the order they were shown. */
  async function shownSince(projectId: string, since: Date) {
    return (await database!.pool.query<{ target_id: string; session_id: string }>(
      'SELECT target_id, session_id FROM exercise_administrations WHERE project_id = $1 AND shown_at >= $2 ORDER BY shown_at, id', [projectId, since],
    )).rows;
  }

  it('reads review facts recorded before V04, without a mode, as ordinary in the history and in the stream (finding 1)', async () => {
    const projectId = await approvedProject('Storico prima di V04');
    await studied(projectId);
    await travel(30);
    const plan = await planOf();
    const started = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version });
    expect(started.status).toBe(200);
    await answer(projectId, started.body.refs!.exerciseId!);
    const review = (await client.getProject(projectId)).review!;
    expect((await command(projectId, 'next_review', { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version })).status).toBe(200);

    // The facts as the first parent of V04 wrote them: the same view without `mode`.
    const stripped = await database!.pool.query<{ seq: number }>(
      "UPDATE project_events SET data = data - 'mode' WHERE project_id = $1 AND event_type IN ('review_started', 'review_advanced', 'review_completed') RETURNING seq",
      [projectId],
    );
    expect(stripped.rowCount).toBe(2);
    const firstSeq = Math.min(...stripped.rows.map((row) => Number(row.seq)));

    const history = await eventsOf(projectId);
    const reviewFacts = history.filter((event) => ['review_started', 'review_advanced', 'review_completed'].includes(event.type));
    expect(reviewFacts.map((event) => event.type)).toEqual(['review_started', 'review_advanced']);
    for (const fact of reviewFacts) expect(fact.data).toMatchObject({ reviewId: review.reviewId, mode: 'ordinary' });

    const transcript = await streamFrom(projectId, firstSeq - 1, 'review_advanced');
    expect(transcript).not.toMatch(/event: resync/);
    expect(transcript).toContain('event: review_started\n');
    expect(transcript).toContain('event: review_advanced\n');
    expect(transcript).toContain('"mode":"ordinary"');

    // A stored snapshot fact can carry the project's review too: the same reading applies inside it.
    const snapshot = JSON.parse(JSON.stringify(await client.getProject(projectId))) as { review: Record<string, unknown> } & Record<string, unknown>;
    delete snapshot.review.mode;
    const nested = projectEventFromRow({
      seq: 1, event_id: crypto.randomUUID(), project_id: projectId, schema_version: 1, session_id: null, event_type: 'repository_import_failed',
      occurred_at: now, recorded_at: now, caused_by: null, refs: { projectId }, data: snapshot, support_deleted: false,
    });
    expect(nested?.data).toMatchObject({ review: { reviewId: review.reviewId, mode: 'ordinary' } });
  }, 600_000);

  it('forgets the erased parent session in the continuation it started, now and in its history (finding 2)', async () => {
    const projectId = await approvedProject('Prosecuzione di una sessione cancellata');
    await studied(projectId);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    await travel(30);
    const plan = await planOf();
    const started = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: plan.version });
    const parentSessionId = started.body.refs!.sessionId!;
    await answer(projectId, started.body.refs!.exerciseId!);
    const review = (await client.getProject(projectId)).review!;
    expect((await command(projectId, 'next_review', { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version })).status).toBe(200);
    const continued = await command(projectId, 'continue_review', { commandId: newCommandId(), reviewSessionId: parentSessionId });
    expect(continued.body.outcome).toBe('started');
    const childSessionId = continued.body.refs!.sessionId!;
    const fact = async () => (await eventsOf(projectId)).find((event) => event.type === 'review_continuation_started' && event.data.sessionId === childSessionId);
    expect((await fact())?.data).toMatchObject({ parentSessionId });

    expect(await environment!.runCli(['erase', '--session', parentSessionId])).toBe('Session erased.');

    const child = (await planOf()).sessions.find((session) => session.sessionId === childSessionId)!;
    expect(child).toMatchObject({ mode: 'voluntary', status: 'active' });
    expect(child).not.toHaveProperty('parentSessionId');
    const kept = await fact();
    expect(kept?.data).toMatchObject({ sessionId: childSessionId, mode: 'voluntary', budgetExceeded: true });
    expect(kept?.data).not.toHaveProperty('parentSessionId');
    expect(JSON.stringify(await eventsOf(projectId))).not.toContain(parentSessionId);
  }, 600_000);

  it('plans no target a quick session still holds, and never administers it twice across review sessions (finding 3)', async () => {
    const projectId = await approvedProject('Lampo e piano ordinario');
    await studied(projectId);
    await travel(30);
    const since = now;
    const before = await planOf();
    expect(before.projects.find((entry) => entry.projectId === projectId)?.items.map(({ targetId }) => targetId).sort()).toEqual(TARGET_IDS);

    const quick = await command(projectId, 'start_quick_review', { commandId: newCommandId() });
    expect(quick.body.outcome).toBe('started');
    const [first, second] = quick.body.targetIds!;
    const quickSessionId = quick.body.refs!.sessionId!;
    const third = TARGET_IDS.find((targetId) => targetId !== first && targetId !== second)!;
    // The quick session holds both its targets: the ordinary plan proposes only the third.
    const during = await planOf();
    expect(during.projects.find((entry) => entry.projectId === projectId)?.items.map(({ targetId }) => targetId)).toEqual([third]);

    await answer(projectId, quick.body.refs!.exerciseId!);
    const afterAnswer = await planOf();
    expect(afterAnswer.projects.find((entry) => entry.projectId === projectId)?.items.map(({ targetId }) => targetId)).toEqual([third]);

    // The ordinary review starts on the third target; its answer is saved and its evaluation is still pending (difficulty open).
    const ordinary = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: afterAnswer.version });
    expect(ordinary.status).toBe(200);
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: ordinary.body.refs!.exerciseId!, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });

    // Back to the quick session: its next review is the second target, shown once.
    const reopened = await command(projectId, 'start_quick_review', { commandId: newCommandId() });
    expect(reopened.body.refs?.sessionId).toBe(quickSessionId);
    const quickReview = (await client.getProject(projectId)).review!;
    expect(quickReview.sessionId).toBe(quickSessionId);
    expect((await command(projectId, 'next_review', { commandId: newCommandId(), reviewId: quickReview.reviewId, expectedVersion: quickReview.version })).status).toBe(200);
    // The clock stands still in the test: the administrations share `shown_at`, so they are compared as a set, each target once.
    const shown = await shownSince(projectId, since);
    expect(shown.map(({ target_id: targetId, session_id: sessionId }) => [targetId, sessionId === quickSessionId ? 'quick' : 'ordinary']).sort()).toEqual([
      [first, 'quick'], [third, 'ordinary'], [second, 'quick'],
    ].sort());
  }, 600_000);

  it('writes nothing for an offer that does not start, nor for its replay on another day (finding 4)', async () => {
    durationSeconds = 130;
    const projectId = await approvedProject('Lampo senza review che entri');
    await studied(projectId);
    // Thirty days later nobody has read the plan of the day: the offer is the first request of the day.
    await travel(30);
    const before = await client.getProject(projectId);
    const offer = { commandId: newCommandId() };
    const refused = await command(projectId, 'start_quick_review', offer);
    expect(refused.body).toMatchObject({ outcome: 'no_eligible_review' });
    expect((await client.getProject(projectId)).asOfSeq).toBe(before.asOfSeq);
    expect((await database!.pool.query('SELECT 1 FROM review_plans WHERE plan_day = $1::date', [now.toISOString().slice(0, 10)])).rowCount).toBe(0);

    // The same command the next day replays its receipt and still writes nothing.
    await travel(1);
    const replayed = await command(projectId, 'start_quick_review', offer);
    expect(replayed).toEqual(refused);
    expect((await client.getProject(projectId)).asOfSeq).toBe(before.asOfSeq);
    expect((await database!.pool.query('SELECT 1 FROM review_plans WHERE plan_day = $1::date', [now.toISOString().slice(0, 10)])).rowCount).toBe(0);
  }, 600_000);

  it('publishes a plan version left unpublished by a stop, on a later day, once and with its own day (finding 5)', async () => {
    const projectId = await approvedProject('Piano mai pubblicato');
    await studied(projectId);
    await travel(30);
    const plan = await planOf();
    expect(plan.projects.map((entry) => entry.projectId)).toEqual([projectId]);
    // The process stopped between the commit of the plan and the append of its fact.
    const removed = await database!.pool.query<{ refs: { planId: string }; seq: number }>(
      "DELETE FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned' AND (data->>'version')::int = $2 RETURNING refs, seq", [projectId, plan.version],
    );
    expect(removed.rowCount).toBe(1);
    expect(Number(removed.rows[0]!.seq)).toBe((await client.getProject(projectId)).asOfSeq + 1);
    const planId = removed.rows[0]!.refs.planId;
    // The version was never marked published either: the stop came before its facts.
    await database!.pool.query('UPDATE review_plans SET facts_published_at = NULL WHERE id = $1', [planId]);

    await travel(1);
    await planOf();
    const published = async () => (await eventsOf(projectId)).filter((event) => event.type === 'review_plan_versioned' && event.refs.planId === planId);
    const facts = await published();
    expect(facts).toHaveLength(1);
    expect(facts[0]!.data).toMatchObject({ version: plan.version, planDay: plan.planDay });
    await planOf();
    expect(await published()).toHaveLength(1);
  }, 600_000);

  /** A project whose three 90-second reviews are due, proposed in today's plan; then a day of one minute, which holds none of them. */
  async function proposalRemovedByDuration(topic: string) {
    durationSeconds = 90;
    const projectId = await approvedProject(topic);
    await studied(projectId);
    await travel(30);
    const plan = await planOf();
    expect(plan.projects.map((entry) => entry.projectId)).toEqual([projectId]);
    const before = await client.getProject(projectId);
    const narrowed = await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    const emptied = await planOf();
    expect(emptied).toMatchObject({ version: narrowed.planVersion, projects: [] });
    return { projectId, before, emptied };
  }

  it('tells the project whose proposal a new version removes, in its history and its stream (finding 6)', async () => {
    const { projectId, before, emptied } = await proposalRemovedByDuration('Proposta tolta dal piano');
    const fact = (await eventsOf(projectId)).find((event) => event.type === 'review_plan_versioned' && event.seq > before.asOfSeq);
    expect(fact?.data).toMatchObject({ version: emptied.version, budgetSeconds: 60, trigger: 'duration_changed', estimatedSeconds: 0, items: [] });
    expect(await streamFrom(projectId, before.asOfSeq, 'review_plan_versioned')).toContain('event: review_plan_versioned\n');
  }, 600_000);

  it('names an empty plan by what the queue holds now: reviews longer than the day, then no exercise ready (finding 7)', async () => {
    const self = (await client.listAccounts()).find((account) => account.email === EMAIL)!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    const { projectId, emptied } = await proposalRemovedByDuration('Piano vuoto spiegato');
    // The reviews are ready, only longer than the day's time: the queue is not empty.
    expect(emptied.emptyReason).toBe('over_budget');

    // Every ready item is retired and no replacement is admitted yet: the proposals do not change (none before, none now), the need does.
    holdDrafts = true;
    await client.setTesterView({ active: true });
    const ready = ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted' && entry.itemId && !entry.retirement);
    expect(ready.length).toBeGreaterThanOrEqual(TARGET_IDS.length);
    for (const preparation of ready) await client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: preparation.itemId!, note: 'Ritirato per la prova del piano vuoto' });
    const unserved = await planOf();
    expect(unserved).toMatchObject({ version: emptied.version, projects: [] });
    expect(unserved.emptyReason).toBe('no_exercises');
  }, 600_000);

  // FIX2V04, regression 1: the plan versions written before the marker (V03 days without facts, V04 days with theirs) are history, not
  // work: after the publication migrations only the learner's latest version, if its fact is missing, is published, with its own day.
  it('publishes after the publication migrations only the latest version a stop left, never the versions of past days (FIX2V04, regression 1)', async () => {
    const projectId = await approvedProject('Storico di piani');
    await studied(projectId);
    await travel(30);
    // Four days of plans; each of the first three also changes the duration, a second version of the day.
    for (const minutes of [2, 3, 1]) {
      await planOf();
      await client.setReviewDuration({ commandId: newCommandId(), minutes });
      await travel(1);
    }
    const latest = await planOf();
    const accountId = (await database!.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [EMAIL])).rows[0]!.id;
    const versions = (await database!.pool.query<{ id: string; version: number; plan_day: string }>(
      'SELECT id, version, plan_day::text AS plan_day FROM review_plans WHERE account_id = $1 ORDER BY version', [accountId])).rows;
    const days = [...new Set(versions.map(({ plan_day: day }) => day))];
    expect(days).toHaveLength(4);
    expect(versions.length).toBeGreaterThanOrEqual(7);

    // The state the migrations meet: V04 was deployed on the third day, so the first two days have no fact; the column is new, nothing is
    // marked; and the process that published today's version stopped before its fact.
    await database!.pool.query(
      "DELETE FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned' AND (data->>'planDay' < $2 OR (data->>'version')::int = $3)",
      [projectId, days[2], latest.version],
    );
    await database!.pool.query('UPDATE review_plans SET facts_published_at = NULL WHERE account_id = $1', [accountId]);
    const migrations = new URL('../packages/db/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => /^\d{4}_.*review_plan_publication.*\.sql$/.test(name)).sort()) {
      const statements = (await readFile(new URL(file, migrations), 'utf8')).split(/;\s*\n/)
        .map((statement) => statement.split('\n').filter((line) => !line.startsWith('--')).join('\n').trim())
        .filter((statement) => statement.startsWith('UPDATE'));
      expect(statements.length).toBeGreaterThan(0);
      for (const statement of statements) await database!.pool.query(statement);
    }

    const before = (await client.getProject(projectId)).asOfSeq;
    await planOf();
    const published = (await database!.pool.query<{ data: { version: number; planDay: string } }>(
      "SELECT data FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned' AND seq > $2 ORDER BY seq", [projectId, before])).rows;
    expect(published.map(({ data }) => [data.version, data.planDay])).toEqual([[latest.version, latest.planDay]]);
  }, 900_000);

  // FIX2V04, regression 2: a due review a quick session still holds is a review to do; the reminder counts it as V06 did.
  it('still sends the reminder for a due review held by a quick session left halfway (FIX2V04, regression 2)', async () => {
    const projectId = await approvedProject('Promemoria e lampo');
    await studied(projectId);
    await travel(30);
    const quick = await command(projectId, 'start_quick_review', { commandId: newCommandId() });
    expect(quick.body.outcome).toBe('started');
    const [first, second] = quick.body.targetIds!;
    const third = TARGET_IDS.find((targetId) => targetId !== first && targetId !== second)!;
    // Only the quick session's targets are due: the third was recalled later.
    const moved = await database!.pool.query(
      "UPDATE target_memory_states SET memory = jsonb_set(memory, '{dueAt}', to_jsonb($3::text)) WHERE project_id = $1 AND target_id = $2 AND memory->>'status' = 'scheduled'",
      [projectId, third, new Date(now.getTime() + 10 * DAY).toISOString()],
    );
    expect(moved.rowCount).toBe(1);
    // The first review is answered and evaluated; the learner leaves the quick session before the second.
    await answer(projectId, quick.body.refs!.exerciseId!);

    const accountId = (await database!.pool.query<{ id: string }>('SELECT id FROM accounts WHERE email = $1', [EMAIL])).rows[0]!.id;
    await database!.pool.query('UPDATE accounts SET email_verified_at = $2 WHERE id = $1', [accountId, now]);
    const services = { email: true, push: false };
    expect(await setReminderPreferences(database!.pool, { accountId, commandId: newCommandId(), enabled: true, channel: 'email', localTime: '00:00', timeZone: 'UTC', services, now }))
      .toMatchObject({ kind: 'completed' });
    const { decision } = await claimReminder(database!.pool, { accountId, now, services, limits: { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 } });
    expect(decision).toMatchObject({ send: true, channel: 'email' });
  }, 600_000);
});

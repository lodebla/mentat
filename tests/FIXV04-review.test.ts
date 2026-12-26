// FIXV04: the corrections of the V04 review (reviews/V04-review.md) through the public API, with the V04 acceptance harness: a controlled
// provider, an injected clock and three L2 recall targets made due by studying them and moving the clock. The database is read and
// written only where the review asks for a state the API cannot produce: a fact recorded before V04 (finding 1) and a plan version
// committed by a process that stopped before appending its fact (finding 5). FIX2V04 adds the plan history the publication migrations
// meet and the reminder of a review a quick session holds.
// One instance for the file: each test is its own learner (the review plan, its duration and its reminders are the learner's), created by
// the administrator; the clock only moves forward, and every check is relative to the current instant.
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { claimReminder, createDatabase, setReminderPreferences, type DatabaseConnection } from '../packages/db/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import type { ProjectEvent, ReviewPlanView } from '../packages/contract/src/index';
import { projectEventFromRow } from '../apps/web/src/lib/project-events';

const DAY = 86_400_000;
const TARGET_IDS = ['t1', 't2', 't3'];
const performanceId = crypto.randomUUID();
const ADMIN_EMAIL = 'fixv04@example.test';
const PASSWORD = 'a-long-fixv04-password';

let now = new Date('2026-03-02T03:04:05.000Z');
let environment: TestEnvironment | undefined;
let database: DatabaseConnection | undefined;
let provider: Server | undefined;
let client: MentatClient;
// The learner of the running test and its session cookie.
let email = '';
let cookie = '';
// The estimate of the items the generator writes from now on.
let durationSeconds = 60;
let holdDrafts = false;
const heldDrafts: (() => void)[] = [];
let generated = 0;

const fetchWith = (jar: { cookie: string }): typeof fetch => async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (jar.cookie) headers.set('cookie', jar.cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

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
    // The days travelled make recalls due; they are not a return after a pause (V07), so this instance's pause is beyond them.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now }, limits: { significantPauseHours: 24 * 3650 } });
    database = createDatabase(environment.databaseUrl);
    const admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith({ cookie: '' }) });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
  }, 180_000);

  beforeEach(() => {
    durationSeconds = 60;
  });

  afterEach(() => {
    holdDrafts = false;
    for (const reply of heldDrafts.splice(0)) reply();
  });

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  /** The administrator, signed in again: a travel restarts the web app on another port and moves the clock past the session. */
  async function adminClient(): Promise<MentatClient> {
    const admin = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: fetchWith({ cookie: '' }) });
    await admin.login({ identifier: ADMIN_EMAIL, password: PASSWORD });
    return admin;
  }

  /** A new learner, created by the administrator, signed in as `client`; returns its account id. */
  async function learner(label: string): Promise<string> {
    email = `fixv04-${label}@example.test`;
    const account = await (await adminClient()).createAccount({ email, password: PASSWORD, birthYear: 1990 });
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: email, password: PASSWORD });
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    return account.accountId;
  }

  async function approvedProject(topic: string): Promise<string> {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const works: (string | undefined)[] = [];
    for (const targetId of TARGET_IDS) works.push((await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 })).workId);
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return works.every((workId) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 120_000 }).toBe(true);
    return projectId;
  }

  /** Answers the exercise right, closes its difficulty and waits for the evaluation. */
  async function answer(projectId: string, exerciseId: string): Promise<void> {
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('evaluated');
  }

  /** One right recall of every target in a study session: thirty days later all three are due. Its L1 pass is seeded, so the exercise is the L2 recall. */
  async function studied(projectId: string): Promise<void> {
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    for (const targetId of TARGET_IDS) {
      await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await answer(projectId, exerciseId);
    }
  }

  async function travel(days: number): Promise<void> {
    now = new Date(now.getTime() + days * DAY);
    await environment!.restart();
    cookie = '';
    client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
    await client.login({ identifier: email, password: PASSWORD });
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

  it('forgets the erased parent session in the continuation it started, now and in its history (finding 2)', async () => {
    await learner('prosecuzione');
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
    await learner('lampo');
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

  // FIX2V04, regression 2: a due review a quick session still holds is a review to do; the reminder counts it as V06 did. Its own learner:
  // the quick session is left before its second review is administered and no ordinary review is open, which finding 3 goes past.
  it('still sends the reminder for a due review held by a quick session left halfway (FIX2V04, regression 2)', async () => {
    const accountId = await learner('promemoria');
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

    await database!.pool.query('UPDATE accounts SET email_verified_at = $2 WHERE id = $1', [accountId, now]);
    const services = { email: true, push: false };
    expect(await setReminderPreferences(database!.pool, { accountId, commandId: newCommandId(), enabled: true, channel: 'email', localTime: '00:00', timeZone: 'UTC', services, now }))
      .toMatchObject({ kind: 'completed' });
    const { decision } = await claimReminder(database!.pool, { accountId, now, services, limits: { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 } });
    expect(decision).toMatchObject({ send: true, channel: 'email' });
  }, 600_000);

  it('writes nothing for an offer that does not start, nor for its replay on another day (finding 4)', async () => {
    durationSeconds = 130;
    const accountId = await learner('offerta');
    const projectId = await approvedProject('Lampo senza review che entri');
    await studied(projectId);
    // Thirty days later nobody has read the plan of the day: the offer is the first request of the day.
    await travel(30);
    const plansOfToday = async () => (await database!.pool.query(
      'SELECT 1 FROM review_plans WHERE account_id = $1 AND plan_day = $2::date', [accountId, now.toISOString().slice(0, 10)])).rowCount;
    const before = await client.getProject(projectId);
    const offer = { commandId: newCommandId() };
    const refused = await command(projectId, 'start_quick_review', offer);
    expect(refused.body).toMatchObject({ outcome: 'no_eligible_review' });
    expect((await client.getProject(projectId)).asOfSeq).toBe(before.asOfSeq);
    expect(await plansOfToday()).toBe(0);

    // The same command the next day replays its receipt and still writes nothing.
    await travel(1);
    const replayed = await command(projectId, 'start_quick_review', offer);
    expect(replayed).toEqual(refused);
    expect((await client.getProject(projectId)).asOfSeq).toBe(before.asOfSeq);
    expect(await plansOfToday()).toBe(0);
  }, 600_000);

  it('tells the project whose proposal a new version removes, then names the empty plan by what the queue holds now (findings 6 and 7)', async () => {
    const accountId = await learner('piano-vuoto');
    await (await adminClient()).updateAccount(accountId, { testerViewEnabled: true });
    durationSeconds = 90;
    // A project whose three 90-second reviews are due, proposed in today's plan; then a day of one minute, which holds none of them.
    const projectId = await approvedProject('Proposta tolta dal piano');
    await studied(projectId);
    await travel(30);
    const plan = await planOf();
    expect(plan.projects.map((entry) => entry.projectId)).toEqual([projectId]);
    const before = await client.getProject(projectId);
    const narrowed = await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    const emptied = await planOf();
    expect(emptied).toMatchObject({ version: narrowed.planVersion, projects: [] });

    // Finding 6: the project hears of the removal in its history and its stream.
    const fact = (await eventsOf(projectId)).find((event) => event.type === 'review_plan_versioned' && event.seq > before.asOfSeq);
    expect(fact?.data).toMatchObject({ version: emptied.version, budgetSeconds: 60, trigger: 'duration_changed', estimatedSeconds: 0, items: [] });
    expect(await streamFrom(projectId, before.asOfSeq, 'review_plan_versioned')).toContain('event: review_plan_versioned\n');

    // Finding 7: the reviews are ready, only longer than the day's time: the queue is not empty.
    expect(emptied.emptyReason).toBe('over_budget');
    // Every ready item is retired and no replacement is admitted yet: the proposals do not change (none before, none now), the need does.
    holdDrafts = true;
    await client.setTesterView({ active: true });
    const readyNow = async () => ((await client.getProject(projectId)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted' && entry.itemId && !entry.retirement);
    expect((await readyNow()).length).toBeGreaterThanOrEqual(TARGET_IDS.length);
    // A draft submitted before the hold can still be admitted after one reading: retire until the plan sees no exercise.
    await expect.poll(async () => {
      for (const preparation of await readyNow()) await client.retireExerciseItem(projectId, { commandId: newCommandId(), itemId: preparation.itemId!, note: 'Ritirato per la prova del piano vuoto' });
      return (await planOf()).emptyReason;
    }, { timeout: 120_000, interval: 1_000 }).toBe('no_exercises');
    expect(await planOf()).toMatchObject({ version: emptied.version, projects: [] });
  }, 600_000);

  // Finding 5 on the first day of a plan history; FIX2V04, regression 1, on that history: the plan versions written before the marker (V03
  // days without facts, V04 days with theirs) are history, not work: after the publication migrations only the learner's latest version, if
  // its fact is missing, is published, with its own day. Finding 1 closes on the same project, with its first review.
  it('publishes a version a stop left unpublished on a later day, after the publication migrations only the latest one, and reads review facts recorded before V04 as ordinary (findings 5 and 1, FIX2V04 regression 1)', async () => {
    const accountId = await learner('storico');
    const projectId = await approvedProject('Storico di piani');
    await studied(projectId);
    await travel(30);

    // Finding 5. The first day's second version (a new duration): the process stopped between the commit of the plan and the append of its fact.
    await planOf();
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 2 });
    const plan = await planOf();
    expect(plan.projects.map((entry) => entry.projectId)).toEqual([projectId]);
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
    const publishedOf = async () => (await eventsOf(projectId)).filter((event) => event.type === 'review_plan_versioned' && event.refs.planId === planId);
    const facts = await publishedOf();
    expect(facts).toHaveLength(1);
    expect(facts[0]!.data).toMatchObject({ version: plan.version, planDay: plan.planDay });
    await planOf();
    expect(await publishedOf()).toHaveLength(1);

    // FIX2V04, regression 1. Four days of plans; each of the first three also changes the duration, a second version of the day.
    for (const minutes of [3, 1]) {
      await client.setReviewDuration({ commandId: newCommandId(), minutes });
      await travel(1);
      await planOf();
    }
    const latest = await planOf();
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

    const beforeSeq = (await client.getProject(projectId)).asOfSeq;
    await planOf();
    const published = (await database!.pool.query<{ data: { version: number; planDay: string } }>(
      "SELECT data FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned' AND seq > $2 ORDER BY seq", [projectId, beforeSeq])).rows;
    expect(published.map(({ data }) => [data.version, data.planDay])).toEqual([[latest.version, latest.planDay]]);

    // Finding 1: the project's first review, started and advanced on a day of ten minutes, which holds the three due reviews.
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
    const reviewPlan = await planOf();
    expect(reviewPlan.projects.find((entry) => entry.projectId === projectId)?.items).toHaveLength(TARGET_IDS.length);
    const started = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: reviewPlan.version });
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
    for (const reviewFact of reviewFacts) expect(reviewFact.data).toMatchObject({ reviewId: review.reviewId, mode: 'ordinary' });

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
  }, 900_000);

  // LEARNQA: two continuations started together on two projects of one account, the first starts of a day not planned yet: each plans the
  // day in its own transaction. Each holds its project at the point the other one asks for it (a blocker holds both active sessions until
  // both requests wait), then both go on: neither may end in a deadlock.
  it('starts two reviews of a day not planned yet on two projects at the same instant without a deadlock', async () => {
    await learner('stallo');
    // A's items take two minutes, B's one: a three-minute day holds the first target of each project and nothing more.
    durationSeconds = 120;
    const a = await approvedProject('Ripasso concorrente A');
    await studied(a);
    durationSeconds = 60;
    const b = await approvedProject('Ripasso concorrente B');
    await studied(b);
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 3 });
    await travel(30);
    const plan = await planOf();
    expect(plan.projects.map(({ projectId, items }) => [projectId, items.map(({ targetId }) => targetId)]).sort())
      .toEqual([[a, ['t1']], [b, ['t1']]].sort());
    const parents: Record<string, string> = {};
    for (const projectId of [a, b]) {
      const started = await command(projectId, 'start_review', { commandId: newCommandId(), expectedPlanVersion: (await planOf()).version });
      parents[projectId] = started.body.refs!.sessionId!;
      await answer(projectId, started.body.refs!.exerciseId!);
      const review = (await client.getProject(projectId)).review!;
      expect((await command(projectId, 'next_review', { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version })).status).toBe(200);
      expect((await client.getProject(projectId)).review).toMatchObject({ status: 'completed' });
    }

    // The next day, before anything plans it.
    await travel(1);
    const blocker = await database!.pool.connect();
    try {
      await blocker.query('BEGIN');
      expect((await blocker.query("SELECT id FROM learning_sessions WHERE project_id = ANY($1::uuid[]) AND status = 'active' FOR UPDATE", [[a, b]])).rowCount).toBe(2);
      const replies = Promise.all([a, b].map((projectId) => command(projectId, 'continue_review', { commandId: newCommandId(), reviewSessionId: parents[projectId] })));
      const blockerPid = (await blocker.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      // The worker uses the same database and may be waiting for a lock too.
      await expect.poll(async () => (await database!.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND pid <> $1", [blockerPid])).rowCount).toBeGreaterThanOrEqual(2);
      await blocker.query('COMMIT');
      const settled = await replies;
      expect(settled.map((reply) => reply.status)).toEqual([200, 200]);
      expect(settled.map((reply) => reply.body.outcome)).toEqual(['started', 'started']);
    } finally {
      await blocker.query('ROLLBACK').catch(() => undefined);
      blocker.release();
    }
  }, 900_000);
});

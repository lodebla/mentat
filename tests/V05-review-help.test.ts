// V05: what the Tutor knows and may address during a review, an explicit change of node from a review, facts written before V05,
// and the targeted erasure of a review session with the conversation held between its trials. Public API, Postgres and worker real;
// the provider is controlled at the pi-ai boundary and its tutor calls are told apart by model.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';
import { isProjectSnapshotEventType, projectEventFromRow, type ProjectEventRow } from '../apps/web/src/lib/project-events';

type ScriptedTool = { name: string; args: object };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content?: string | { text?: string }[] | null }[] };

// basics (z1) is a prerequisite of joins (a1); other (o1) stands apart. Target names order the queue: a1, o1, z1.
const CONCEPTS = [
  { id: 'basics', title: 'Basi', estimatedMinutes: 30, prerequisiteIds: [] },
  { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basics'] },
  { id: 'other', title: 'Altro', estimatedMinutes: 30, prerequisiteIds: [] },
];
const TARGETS = [
  { id: 'a1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
  { id: 'o1', conceptId: 'other', revision: '1', statement: 'Spiegare altro', requiredLevel: 2 },
  { id: 'z1', conceptId: 'basics', revision: '1', statement: 'Spiegare le basi', requiredLevel: 2 },
];
const LEARNER_WORDS = 'parola-unica-v05-fra-le-prove';
const TUTOR_WORDS = 'spiegazione-unica-v05-fra-le-prove';
const performanceId = crypto.randomUUID();
// The scripted steps of a Tutor turn, each for the requests that carry the learner message `when`: a background turn (the return turn
// after an evaluation) never consumes them. Every Tutor call is recorded with the text of its messages, to tell the turns apart.
const tutorScript: (ScriptedTool & { when: string })[] = [];
const tutorCalls: { name: string; context: Record<string, unknown>; transcript: string }[] = [];
// While set, the Tutor's replies wait for it: a turn stays running as long as the test needs (FIXV05).
let tutorGate: Promise<void> | null = null;
let tutorRequests = 0;

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
let projectId = '';
let firstReview = { sessionId: '', reviewId: '' };
let secondReview = { sessionId: '', reviewId: '' };

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const explain = (conceptId: string, message: string): ScriptedTool => ({ name: 'explain', args: { conceptId, intent: 'Ripassare senza valutare', presentation: { message } } });

function text(content: string | { text?: string }[] | null | undefined): string {
  return typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');
}

/**
 * The learner message a Tutor turn answers: the last conversation entry of its context when the learner wrote it. A return turn after an
 * evaluation carries `evento` and answers no message, so it never takes a step scripted for a message (nor does a turn whose last entry
 * is the Tutor's).
 */
function turnMessage(context: Record<string, unknown>): string {
  if ('evento' in context) return '';
  const last = (context.conversation as { entries?: { author?: string; text?: string }[] } | undefined)?.entries?.at(-1);
  return last?.author === 'learner' ? last.text ?? '' : '';
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', async () => {
    const input = JSON.parse(body) as ProviderInput;
    if (input.model === 'tutor') {
      tutorRequests++;
      if (tutorGate) await tutorGate;
    }
    let name = input.tools[0]!.function.name;
    const last = text(input.messages.findLast((message) => message.role === 'user')?.content ?? '');
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(last) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number; draft?: object } : {};
    let output: unknown;
    if (input.model === 'tutor') {
      // The context of the turn is the first user message: structured data between the untrusted-data markers.
      const first = text(input.messages.find((message) => message.role === 'user')?.content);
      const context = JSON.parse(first.slice(first.indexOf('{'), first.lastIndexOf('}') + 1)) as Record<string, unknown>;
      const transcript = turnMessage(context);
      const index = transcript ? tutorScript.findIndex((step) => transcript.includes(step.when)) : -1;
      const next = index >= 0 ? tutorScript.splice(index, 1)[0]! : explain('joins', 'Una join collega due tabelle.');
      name = next.name;
      output = next.args;
      tutorCalls.push({ name, context, transcript });
    } else if (name === 'propose_roadmap') {
      output = { version: '1', concepts: CONCEPTS, targets: TARGETS, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: CONCEPTS.map(({ id }) => id) }] };
    } else if (name === 'submit_exercise_draft') {
      const targetId = preparation.targetId ?? 'a1';
      output = { item: {
        itemId: preparation.itemId ?? `v05-help-${++generated}`, knowledgeTarget: targetId, targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: preparation.level ?? 2, type: 'completion',
        prompt: `Quale join conserva le righe di sinistra? (${targetId} ${generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'v05', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"v05","object":"chat.completion.chunk","created":1,"model":"v05","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function allEvents(): Promise<ProjectEvent[]> {
  const events: ProjectEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

/** The SSE replay from the start of the log, read until `name` arrives. */
async function replayUntil(name: string): Promise<string> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=0&protocol=1`, { signal: AbortSignal.timeout(60_000) });
  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let transcript = '';
  try {
    while (!transcript.includes(`event: ${name}`)) {
      const next = await reader.read();
      if (next.done) throw new Error(`Event stream closed before ${name}: ${transcript.slice(-500)}`);
      transcript += decoder.decode(next.value, { stream: true });
    }
    return transcript;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function answer(exercise: ExerciseView, correct: boolean): Promise<void> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId,
    answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase).toBe('difficulty_pending');
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function openExercise(sessionId: string): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = ((await client.getProject(projectId)).exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function startReview(): Promise<{ sessionId: string; reviewId: string }> {
  const receipt = await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: (await client.getReviewPlan()).version });
  return { sessionId: receipt.refs.sessionId!, reviewId: receipt.refs.reviewId! };
}

/** One learner message and the Tutor's reply: the turn settles idle with exactly one new Tutor entry. */
async function talk(sessionId: string, words: string, script: readonly ScriptedTool[]): Promise<ProjectSnapshot> {
  const before = await client.getProject(projectId);
  const known = new Set((before.conversation?.entries ?? []).map((entry) => entry.entryId));
  tutorScript.push(...script.map((step) => ({ ...step, when: words })));
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion, text: words });
  await expect.poll(async () => {
    const conversation = (await client.getProject(projectId)).conversation;
    return conversation?.status === 'idle' && conversation.entries.some((entry) => entry.author === 'tutor' && !known.has(entry.entryId));
  }, { timeout: 60_000 }).toBe(true);
  return client.getProject(projectId);
}

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * 86_400_000);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'v05-help@example.test', password: 'a-long-v05-help-password' });
}

/** More ready items, so that every review day finds one for each target. */
async function prepareMore(targetIds: readonly string[]): Promise<void> {
  const preparations = await Promise.all(targetIds.map((targetId) => client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 })));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every((preparation) => snapshot.exercisePreparations?.some((entry) => entry.workId === preparation.workId && entry.status === 'admitted'));
  }, { timeout: 120_000 }).toBe(true);
}

/** The current review session to its end: every trial answered, right when `correct` says so, until «Prossimo ripasso» closes it. */
async function finishReview(correct: (targetId: string) => boolean): Promise<void> {
  const { reviewId, sessionId } = (await client.getProject(projectId)).review!;
  for (;;) {
    const snapshot = await client.getProject(projectId);
    expect(snapshot.review?.reviewId).toBe(reviewId);
    if (snapshot.review!.status === 'completed') return;
    const open = (snapshot.exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    if (open) await answer(open, correct(open.targetId));
    else await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: snapshot.review!.version });
  }
}

/** One review day ten days later, answered as `correct` says. */
async function reviewDay(correct: (targetId: string) => boolean): Promise<void> {
  await travel(10);
  await startReview();
  await finishReview(correct);
}

describe('V05: help and conversation between review trials', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'v05-help@example.test', password: 'a-long-v05-help-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 600_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  // expect.poll works only inside a test: the shared project is prepared by the first one, which the others build on.
  it('prepares a project whose three targets are learned and due ten days later', async () => {
    projectId = (await client.createProject({ commandId: newCommandId(), topic: 'Aiuto fra le prove', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version! });
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
    }, { timeout: 120_000 }).toBe(true);
    // A second ready item per target, so that each review finds one besides the item the target was learned with.
    const preparations = await Promise.all(TARGETS.map(({ id }) => client.prepareExercise(projectId, { commandId: newCommandId(), targetId: id, level: 2 })));
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every((preparation) => snapshot.exercisePreparations?.some((entry) => entry.workId === preparation.workId && entry.status === 'admitted'));
    }, { timeout: 120_000 }).toBe(true);
    // Every target learned with one pass at its required level: basics, joins and other are learned.
    for (const { id } of TARGETS) {
      // Already passed at level 1: the study exercise is the level-2 recall item.
      await seedStudyPass(environment.databaseUrl, { projectId, targetId: id, at: now });
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: id });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
      await answer(await client.getExercise(projectId, exerciseId), true);
    }
    await travel(10);
  }, 600_000);

  it('gives the Tutor the planned reviews and the learned prerequisites to review, which it may address, and no other node', async () => {
    // One minute holds a1 only: basics (z1) is due, learned and a prerequisite of joins, but outside today's plan.
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 1 });
    expect((await client.getReviewPlan()).projects.find((entry) => entry.projectId === projectId)?.items.map(({ targetId }) => targetId)).toEqual(['a1']);
    firstReview = await startReview();
    const exercise = await openExercise(firstReview.sessionId);
    expect(exercise.targetId).toBe('a1');

    // During the trial the conversation stays closed: no help while a trial is open.
    const during = await client.getProject(projectId);
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: firstReview.sessionId, expectedActivationVersion: during.focus.activationVersion, text: 'Aiutami.' }))
      .rejects.toMatchObject({ code: 'conflict', details: { conflictType: 'exercise_answer_required' } });
    await answer(exercise, false);
    const exercisesBefore = ((await client.getProject(projectId)).exercises ?? []).map((entry) => entry.exerciseId);

    const calls = tutorCalls.length;
    const after = await talk(firstReview.sessionId, 'Ripassiamo le basi che servono qui.', [
      explain('other', 'Parliamo di un altro nodo.'),
      explain('basics', 'Le basi: una tabella ha righe e colonne.'),
    ]);
    // The unrelated node is refused before any effect; the learned prerequisite to review is explained.
    const turnCalls = tutorCalls.slice(calls).filter(({ transcript }) => transcript.includes('Ripassiamo le basi che servono qui.'));
    expect(turnCalls.map(({ name }) => name)).toEqual(['explain', 'explain']);
    const added = (after.conversation?.entries ?? []).filter((entry) => entry.author === 'tutor');
    expect(added.map((entry) => [entry.action, entry.text])).toEqual([['explain', 'Le basi: una tabella ha righe e colonne.']]);
    const context = turnCalls[0]!.context as { review?: { items?: { targetId: string; state: string }[] }; prerequisiti_da_ripassare?: unknown };
    expect(context.review?.items?.map(({ targetId, state }) => [targetId, state])).toEqual([['a1', 'verified']]);
    expect(context.prerequisiti_da_ripassare).toEqual([
      { conceptId: 'basics', targets: [expect.objectContaining({ targetId: 'z1', targetRevision: '1', reason: 'due' })] },
    ]);
    // Nothing was administered or graded by the conversation.
    expect(((await client.getProject(projectId)).exercises ?? []).map((entry) => entry.exerciseId)).toEqual(exercisesBefore);
    // The conversation neither completes nor advances the review: «Prossimo ripasso» does, and with the plan done it closes it.
    const open = (await client.getProject(projectId)).review!;
    expect(open).toMatchObject({ reviewId: firstReview.reviewId, status: 'started', position: 1 });
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId: open.reviewId, expectedVersion: open.version });
    expect((await client.getProject(projectId)).review).toMatchObject({ reviewId: firstReview.reviewId, status: 'completed', endReason: 'plan_completed' });
    await client.setReviewDuration({ commandId: newCommandId(), minutes: 10 });
  }, 600_000);

  it('an explicit request to change node from a review takes the atomic session switch and leaves the remaining reviews not completed', async () => {
    await travel(10);
    const plan = await client.getReviewPlan();
    const planned = plan.projects.find((entry) => entry.projectId === projectId)!.items.map(({ targetId }) => targetId);
    expect(planned.length).toBeGreaterThan(1);
    secondReview = await startReview();
    const first = await openExercise(secondReview.sessionId);
    await answer(first, true);
    const talked = await talk(secondReview.sessionId, LEARNER_WORDS, [explain((await client.getProject(projectId)).focus.sessions
      .find((session) => session.sessionId === secondReview.sessionId)!.nodeId, TUTOR_WORDS)]);
    expect(talked.conversation?.entries.map((entry) => entry.text)).toEqual(expect.arrayContaining([LEARNER_WORDS, TUTOR_WORDS]));

    // The code recognizes the request, with no provider call, and proposes the choice of node.
    const calls = tutorCalls.length;
    const before = await client.getProject(projectId);
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: secondReview.sessionId, expectedActivationVersion: before.focus.activationVersion, text: 'Passiamo al prossimo nodo' });
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.asOfSeq > receipt.seq && snapshot.conversation?.status === 'idle' ? snapshot.conversation.nextStep?.reason ?? null : null;
    }, { timeout: 60_000 }).toBe('learner_request');
    expect(tutorCalls.slice(calls).filter(({ transcript }) => transcript.includes('Passiamo al prossimo nodo'))).toEqual([]);
    const proposed = await client.getProject(projectId);
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: proposed.focus.activationVersion });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: proposed.focus.activationVersion, nodeId: 'other', access: 'learner_request' });

    const switched = await client.getProject(projectId);
    const study = switched.focus.sessions.find((session) => session.sessionId === switched.focus.activeSessionId)!;
    expect(study).toMatchObject({ nodeId: 'other', kind: 'study', status: 'active' });
    expect(switched.focus.sessions.find((session) => session.sessionId === secondReview.sessionId)).toMatchObject({ kind: 'review', status: 'suspended' });
    expect(switched.review).toMatchObject({ reviewId: secondReview.reviewId, status: 'started', endReason: null });
    expect(switched.review!.items.filter((item) => item.state === 'pending').length).toBe(planned.length - 1);
    const events = await allEvents();
    expect(events.filter((event) => event.type === 'review_completed' && event.refs.reviewId === secondReview.reviewId)).toEqual([]);
    expect(events.some((event) => event.type === 'session_switched' && event.refs.previousSessionId === secondReview.sessionId)).toBe(true);
  }, 600_000);

  it('reads the review facts written before V05, without the offer, in the history and in the SSE replay', async () => {
    // Facts stored before V05 carry no `explainAgain` in the review view.
    const stripped = await database.pool.query(
      "UPDATE project_events SET data = data - 'explainAgain' WHERE project_id = $1 AND event_type IN ('review_started', 'review_advanced', 'review_completed') AND data ? 'explainAgain'",
      [projectId],
    );
    expect(stripped.rowCount).toBeGreaterThan(0);
    const events = await allEvents();
    const reviewFacts = events.filter((event) => event.type === 'review_started' || event.type === 'review_advanced' || event.type === 'review_completed');
    expect(reviewFacts.length).toBe(stripped.rowCount);
    expect(reviewFacts.every((event) => !('explainAgain' in (event.data as object)))).toBe(true);
    expect(await replayUntil('review_completed')).toContain(`"reviewId":"${firstReview.reviewId}"`);
    // The current views still carry it.
    expect((await client.getReviewPlan()).sessions.every((session) => 'explainAgain' in session)).toBe(true);
  }, 300_000);

  it('erasing a review session takes away the conversation held between its trials', async () => {
    const turns = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1', [secondReview.sessionId])).rows.map(({ id }) => id);
    expect(turns.length).toBeGreaterThan(0);
    // The erased review session was entered from the first one (a switch names it as previous): the first keeps its trial and evidence.
    const firstEvidence = 'SELECT e.id FROM exercise_evidences e JOIN exercise_administrations a ON a.id = e.exercise_id WHERE a.session_id = $1 ORDER BY e.id';
    const firstEvidenceBefore = (await database.pool.query(firstEvidence, [firstReview.sessionId])).rows;
    expect(firstEvidenceBefore.length).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--session', secondReview.sessionId])).toBe('Session erased.');
    expect((await database.pool.query(firstEvidence, [firstReview.sessionId])).rows).toEqual(firstEvidenceBefore);

    for (const [table, column] of [['tutor_entries', 'session_id'], ['tutor_turns', 'session_id'], ['learning_sessions', 'id'], ['project_events', 'session_id']] as const) {
      expect((await database.pool.query(`SELECT 1 FROM ${table} WHERE ${column} = $1`, [secondReview.sessionId])).rowCount, table).toBe(0);
    }
    expect((await database.pool.query('SELECT 1 FROM provider_attempts WHERE tutor_turn_id = ANY($1::uuid[])', [turns])).rowCount).toBe(0);
    // No copy of the learner's words or of the Tutor's reply survives anywhere in the database.
    const tables = await database.pool.query<{ table_name: string }>("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'");
    for (const { table_name: table } of tables.rows) {
      for (const words of [LEARNER_WORDS, TUTOR_WORDS]) {
        const found = await database.pool.query(`SELECT 1 FROM "${table}" t WHERE t::text LIKE $1 LIMIT 1`, [`%${words}%`]);
        expect(found.rowCount, `${table} keeps «${words}»`).toBe(0);
      }
    }
    const snapshot = await client.getProject(projectId);
    expect(JSON.stringify(snapshot)).not.toContain(secondReview.sessionId);
    // Every fact of the log keeps the public contract after the erasure (named here, so that a broken one is readable).
    const rows = await database.pool.query<ProjectEventRow>(
      `SELECT seq, event_id, project_id, schema_version, session_id, event_type, occurred_at, recorded_at, caused_by, refs, support_deleted, data
       FROM project_events WHERE project_id = $1 ORDER BY seq`, [projectId]);
    expect(rows.rows.filter((row) => !isProjectSnapshotEventType(row.event_type) && projectEventFromRow(row) === null)
      .map((row) => ({ seq: row.seq, type: row.event_type, refs: row.refs, data: row.data }))).toEqual([]);
    expect(JSON.stringify(await allEvents())).not.toContain(LEARNER_WORDS);
    // The first review session, with its own conversation, is untouched.
    expect((await database.pool.query('SELECT 1 FROM tutor_entries WHERE session_id = $1', [firstReview.sessionId])).rowCount).toBeGreaterThan(0);
  }, 300_000);

  it('a «Spiegami di nuovo questo» intent in a study session does not widen the Tutor beyond its node (FIXV05)', async () => {
    const before = await client.getProject(projectId);
    const study = before.focus.sessions.find((session) => session.sessionId === before.focus.activeSessionId)!;
    expect(study).toMatchObject({ kind: 'study', nodeId: 'other' });
    const known = new Set((before.conversation?.entries ?? []).map((entry) => entry.entryId));
    const calls = tutorCalls.length;
    // a1 belongs to joins, another node: the intent names it, but only a review turn may address it.
    tutorScript.push(...[explain('joins', 'Le join, fuori da questo nodo.'), explain('other', 'Restiamo su questo nodo.')].map((step) => ({ ...step, when: 'Spiegami di nuovo questo' })));
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId: study.sessionId, expectedActivationVersion: before.focus.activationVersion,
      text: 'Spiegami di nuovo questo', explainAgain: { label: 'Spiegami di nuovo questo', targetId: 'a1', targetRevision: '1', level: 2 } });
    await expect.poll(async () => {
      const conversation = (await client.getProject(projectId)).conversation;
      return conversation?.status === 'idle' && conversation.entries.some((entry) => entry.author === 'tutor' && !known.has(entry.entryId));
    }, { timeout: 60_000 }).toBe(true);
    tutorScript.length = 0;
    expect(tutorCalls.slice(calls).filter(({ transcript }) => transcript.includes('Spiegami di nuovo questo')).map(({ name }) => name)).toEqual(['explain', 'explain']);
    const added = ((await client.getProject(projectId)).conversation?.entries ?? []).filter((entry) => entry.author === 'tutor' && !known.has(entry.entryId));
    expect(added.map((entry) => entry.text)).toEqual(['Restiamo su questo nodo.']);
  }, 300_000);

  it('offers «Spiegami di nuovo questo» in the middle of a session, after the previous trial closes, and still presents the planned trial', async () => {
    await prepareMore(['a1', 'a1', 'o1', 'o1', 'o1', 'z1', 'z1', 'z1']);
    await reviewDay((targetId) => targetId === 'a1');
    await reviewDay((targetId) => targetId === 'a1');

    // o1 and z1 have two non-pass outcomes each: both are planned first, so the second offer stands after a trial of the session.
    await travel(10);
    const planned = (await client.getReviewPlan()).projects.find((entry) => entry.projectId === projectId)!.items.map(({ targetId }) => targetId);
    expect(planned.slice(0, 2).sort()).toEqual(['o1', 'z1']);
    const { sessionId, reviewId } = await startReview();
    const started = await client.getProject(projectId);
    expect(started.review).toMatchObject({ reviewId, position: 0, currentExerciseId: null, explainAgain: { targetId: planned[0], level: 2 } });
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: started.review!.version });
    const first = await openExercise(sessionId);
    expect(first.targetId).toBe(planned[0]);
    // While the trial is open there is no offer, neither in the session nor in the plan.
    expect((await client.getProject(projectId)).review?.explainAgain).toBeNull();
    expect((await client.getReviewPlan()).sessions.find((session) => session.sessionId === sessionId)?.explainAgain).toBeNull();
    await answer(first, true);

    // The trial closed: the offer for the next planned target stands, in the snapshot and in the plan, and administers nothing.
    const between = await client.getProject(projectId);
    const offer = { label: 'Spiegami di nuovo questo', targetId: planned[1], targetRevision: '1', level: 2 };
    // currentExerciseId still names the closed trial: no trial of the session is open.
    expect(between.review).toMatchObject({ reviewId, status: 'started', position: 1, currentExerciseId: first.exerciseId, explainAgain: offer });
    expect((between.exercises ?? []).filter((entry) => entry.sessionId === sessionId && entry.phase !== 'evaluated')).toEqual([]);
    expect((await client.getReviewPlan()).sessions.find((session) => session.sessionId === sessionId)?.explainAgain).toEqual(offer);
    const administered = 'SELECT id FROM exercise_administrations WHERE project_id = $1 ORDER BY id';
    const administeredBetween = (await database.pool.query(administered, [projectId])).rows;
    expect(((await client.getProject(projectId)).exercises ?? []).map((entry) => [entry.exerciseId, entry.phase]))
      .toEqual((between.exercises ?? []).map((entry) => [entry.exerciseId, entry.phase]));
    expect((await database.pool.query(administered, [projectId])).rows).toEqual(administeredBetween);

    // Ignored, the offer never blocks: «Prossimo ripasso» presents the planned trial of that target.
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: between.review!.version });
    const second = await openExercise(sessionId);
    expect(second.targetId).toBe(planned[1]);
    // `position` counts the planned items reached: the second one is now reached, and its trial is open.
    expect((await client.getProject(projectId)).review).toMatchObject({ reviewId, position: 2, currentExerciseId: second.exerciseId, explainAgain: null });
  }, 900_000);

  it('«Prossimo ripasso» wins over a Tutor turn still answering: nothing is published while the trial is open (FIXV05)', async () => {
    // The previous session ends wrong; two more days with every answer wrong: every planned target has its last two trials not passed.
    await finishReview(() => false);
    await prepareMore(['a1', 'a1', 'a1', 'o1', 'o1', 'o1', 'z1', 'z1', 'z1']);
    await reviewDay(() => false);
    await reviewDay(() => false);
    await travel(10);
    const planned = (await client.getReviewPlan()).projects.find((entry) => entry.projectId === projectId)!.items.map(({ targetId }) => targetId);
    expect(planned.length).toBeGreaterThanOrEqual(2);
    const { sessionId, reviewId } = await startReview();
    const started = await client.getProject(projectId);
    expect(started.review).toMatchObject({ reviewId, position: 0, currentExerciseId: null, explainAgain: { targetId: planned[0] } });

    // Finding 1: the learner chooses the offer and, while the Tutor is still answering, «Prossimo ripasso».
    const gate = Promise.withResolvers<void>();
    tutorGate = gate.promise;
    const requests = tutorRequests;
    const calls = tutorCalls.length;
    const tutorEntries = "SELECT id FROM tutor_entries WHERE session_id = $1 AND author = 'tutor' ORDER BY id";
    const entriesBefore = (await database.pool.query(tutorEntries, [sessionId])).rows;
    tutorScript.push({ ...explain(started.review!.items[0]!.conceptId, 'Una spiegazione arrivata tardi.'), when: 'Spiegami di nuovo questo' });
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: started.focus.activationVersion,
      text: 'Spiegami di nuovo questo', explainAgain: started.review!.explainAgain! });
    await expect.poll(() => tutorRequests, { timeout: 60_000 }).toBeGreaterThan(requests);
    const turn = (await database.pool.query<{ id: string }>("SELECT id FROM tutor_turns WHERE session_id = $1 AND status IN ('accepted', 'running')", [sessionId])).rows;
    expect(turn).toHaveLength(1);
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: (await client.getProject(projectId)).review!.version });
    const first = await openExercise(sessionId);
    expect(first.targetId).toBe(planned[0]);
    tutorGate = null;
    gate.resolve();
    // The provider answered and the turn is over: it published nothing while the trial is open.
    await expect.poll(() => tutorCalls.slice(calls).filter(({ transcript }) => transcript.includes('Spiegami di nuovo questo')).length, { timeout: 60_000 }).toBeGreaterThan(0);
    await expect.poll(async () => {
      const status = (await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE id = $1', [turn[0]!.id])).rows[0]?.status;
      return status !== 'accepted' && status !== 'running';
    }, { timeout: 60_000 }).toBe(true);
    expect((await client.getExercise(projectId, first.exerciseId)).phase).toBe('awaiting_answer');
    expect((await database.pool.query(tutorEntries, [sessionId])).rows).toEqual(entriesBefore);
    await answer(first, false);
  }, 1_200_000);

  it('the offer between trials names the trial «Prossimo ripasso» will really present, past an item it skips (FIXV05)', async () => {
    const { sessionId, reviewId } = (await client.getProject(projectId)).review!;
    const open = ((await client.getProject(projectId)).exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    if (open) await answer(open, false);
    // The next planned item has no ready exercise any more, so «Prossimo ripasso» skips it.
    const between = (await client.getProject(projectId)).review!;
    expect(between.status).toBe('started');
    const skipped = between.items[between.position]!;
    await database.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'FIXV05: no ready item', target_id, target_revision, level, now()
       FROM exercise_preparations WHERE project_id = $1 AND target_id = $2 AND status = 'admitted' AND item_id IS NOT NULL
       ON CONFLICT DO NOTHING`, [projectId, skipped.targetId]);
    const shown = (await client.getProject(projectId)).review!;
    const shownInPlan = (await client.getReviewPlan()).sessions.find((session) => session.sessionId === sessionId)!.explainAgain;
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: shown.version });
    const presented = ((await client.getProject(projectId)).exercises ?? []).find((entry) => entry.sessionId === sessionId && entry.phase === 'awaiting_answer');
    expect(presented?.targetId).not.toBe(skipped.targetId);
    // The offer named exactly the trial that came, and none when none came.
    expect(shown.explainAgain?.targetId ?? null).toBe(presented?.targetId ?? null);
    expect(shownInPlan?.targetId ?? null).toBe(presented?.targetId ?? null);
  }, 300_000);
});

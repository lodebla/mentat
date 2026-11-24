// File: tests/T21-acceptance.test.ts
// Acceptance test scritto PRIMA dell'implementazione di T21; l'implementer può adattarlo annotando le modifiche, senza indebolirlo.
// Già coperto da V05 e non ripetuto: ask/explain/artifact fra le prove senza nuove prove né valutazioni, `exercise` e `next` del
// Tutor respinti (V05-acceptance test 1), cambio nodo con «Passiamo al prossimo nodo» (V05-review-help).
// Qui: silenzio e chiarimento isolato durante la prova, richiesta esplicita di studiare, ripresa dopo un riavvio con gli stessi ID,
// scadenza FSRS distinta dal piano di review.
//
// API ipotizzate:
// - «Voglio studiare questo nodo» scritto fra due prove è riconosciuto dal codice come la richiesta di cambio nodo, senza chiamare il
//   Tutor: conversation.nextStep.reason === 'learner_request'; seguono next_node e activate_session come in T18/V05
//   (nodeId = nodo della sessione di review, access 'learner_request');
// - la review sospesa si riapre con start_review (reopenReview): stessi refs.sessionId e refs.reviewId, nessuna nuova somministrazione;
// - askExerciseClarification su una prova di review funziona come in studio (E11/T11): un solo `explain`, fuori dalla conversazione.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type ScriptedTool = { name: string; args: object };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type PlanItem = { targetId: string; estimatedDurationSeconds: number; reason: string };
type ReviewPlan = {
  version: number;
  projects: { projectId: string; status: string; items: PlanItem[] }[];
  sessions: { sessionId: string; status: 'active' | 'completed'; targetIds: string[] }[];
};
type HistoryEvent = { type: string; seq: number; refs: Record<string, string | undefined>; data: Record<string, unknown> };

const EMAIL = 't21@example.test';
const PASSWORD = 'a-long-t21-password';
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();
const tutorScript: ScriptedTool[] = [];
const tutorToolCalls: string[] = [];

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment | undefined;
let server: Server | undefined;
let providerUrl = '';
let client: MentatClient;
let cookie = '';
let generated = 0;

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

function tutorExplain(message = 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.'): ScriptedTool {
  return { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare senza valutare', presentation: { message } } };
}

// Answers chosen by the configured model (one model per role); the generator itself takes the final decision.
const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'tutor') {
      const next = tutorScript.shift() ?? tutorExplain();
      name = next.name;
      output = next.args;
      tutorToolCalls.push(name);
    } else if (input.model === 'roadmap') {
      output = {
        version: '1',
        concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      const preparation = JSON.parse(userText(input)) as { draft?: object };
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number };
      name = 'submit_exercise_draft';
      output = { item: {
        itemId: preparation.itemId ?? `t21-item-${++generated}`, knowledgeTarget: preparation.targetId ?? 't1',
        targetRevision: preparation.targetRevision ?? '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: preparation.level ?? 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else if (input.model === 'summary') {
      output = { summary: 'Stavamo ripassando le join.' };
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

async function waitForEvent(projectId: string, after: number, name: string): Promise<string> {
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
    return transcript;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function allEvents(projectId: string): Promise<HistoryEvent[]> {
  const events: HistoryEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...(page.events as unknown as HistoryEvent[]));
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

function planItems(plan: ReviewPlan, projectId: string): PlanItem[] {
  return plan.projects.find((project) => project.projectId === projectId)?.items ?? [];
}

async function memoryOf(projectId: string): Promise<unknown> {
  const lastSeq = Math.max(0, ...(await allEvents(projectId)).map((event) => event.seq));
  const response = await authenticatedFetch(`${environment!.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as Record<string, unknown>;
  delete memory.atSeq;
  return memory;
}

function exercisesInSession(snapshot: ProjectSnapshot, sessionId: string): ExerciseView[] {
  return (snapshot.exercises ?? []).filter((exercise) => exercise.sessionId === sessionId);
}

async function startReview(projectId: string): Promise<{ sessionId: string; reviewId: string }> {
  const before = await client.getProject(projectId);
  const receipt = await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: (await reviewPlan()).version });
  const sessionId = receipt.refs.sessionId;
  const reviewId = receipt.refs.reviewId;
  if (!sessionId || !reviewId) throw new Error('start_review did not return the session and the review.');
  await waitForEvent(projectId, before.asOfSeq, 'review_session_started');
  await expect.poll(async () => (await reviewPlan()).sessions.find((entry) => entry.sessionId === sessionId)?.status).toBe('active');
  return { sessionId, reviewId };
}

async function openReviewExercise(projectId: string, sessionId: string): Promise<ExerciseView> {
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = exercisesInSession(await client.getProject(projectId), sessionId).find((entry) => entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function nextReview(projectId: string, sessionId: string): Promise<ExerciseView> {
  const before = await client.getProject(projectId);
  const known = new Set(exercisesInSession(before, sessionId).map((exercise) => exercise.exerciseId));
  const review = before.review!;
  await client.nextReview(projectId, { commandId: newCommandId(), reviewId: review.reviewId, expectedVersion: review.version });
  await waitForEvent(projectId, before.asOfSeq, 'exercise_administered');
  let exercise: ExerciseView | undefined;
  await expect.poll(async () => {
    exercise = exercisesInSession(await client.getProject(projectId), sessionId).find((entry) => !known.has(entry.exerciseId) && entry.phase === 'awaiting_answer');
    return exercise?.phase ?? null;
  }, { timeout: 60_000 }).toBe('awaiting_answer');
  return exercise!;
}

async function submitAnswer(projectId: string, exerciseId: string, correct: boolean): Promise<void> {
  await client.submitExerciseAnswer(projectId, {
    commandId: newCommandId(), exerciseId,
    answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } },
  });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase).toBe('difficulty_pending');
}

async function closeDifficulty(projectId: string, exerciseId: string): Promise<void> {
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
}

async function answerExercise(projectId: string, exerciseId: string, correct: boolean): Promise<void> {
  await submitAnswer(projectId, exerciseId, correct);
  await closeDifficulty(projectId, exerciseId);
  await expect.poll(async () => (await client.getProject(projectId)).conversation?.status ?? 'idle').toBe('idle');
}

async function tutorTurn(projectId: string, sessionId: string, text: string, script: readonly ScriptedTool[]): Promise<ProjectSnapshot> {
  const before = await client.getProject(projectId);
  const known = new Set((before.conversation?.entries ?? []).map((entry) => entry.entryId));
  tutorScript.push(...script);
  await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: before.focus.activationVersion, text });
  await expect.poll(async () => {
    const conversation = (await client.getProject(projectId)).conversation;
    return conversation?.status === 'idle' && conversation.entries.some((entry) => entry.author === 'tutor' && !known.has(entry.entryId));
  }, { timeout: 60_000 }).toBe(true);
  return client.getProject(projectId);
}

async function projectWithDueReviews(topic: string): Promise<string> {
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
  // A second ready item per target, so that each review finds one besides the item the target was learned with.
  const preparations = await Promise.all(TARGET_IDS.map((targetId) => client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 })));
  await expect.poll(async () => {
    const snapshot = await client.getProject(projectId);
    return preparations.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted'));
  }, { timeout: 120_000 }).toBe(true);
  for (const targetId of TARGET_IDS) {
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 2 });
    await expect.poll(async () => (await client.getExercise(projectId, receipt.refs.exerciseId!)).phase).toBe('awaiting_answer');
    await answerExercise(projectId, receipt.refs.exerciseId!, true);
  }
  await travel(10);
  const due = planItems(await reviewPlan(), projectId).map(({ targetId }) => targetId);
  for (const targetId of TARGET_IDS) expect(due).toContain(targetId);
  return projectId;
}

/** A restart of web and worker at the current instant, then the learner opens the app again. */
async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * 86_400_000);
  await environment!.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment!.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: EMAIL, password: PASSWORD });
}

describe('T21 acceptance: durante la review il codice tiene prove, avanzamento e passaggi di sessione', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    providerUrl = `http://127.0.0.1:${address.port}/v1`;
  });

  beforeEach(async () => {
    cookie = '';
    generated = 0;
    tutorScript.length = 0;
    tutorToolCalls.length = 0;
    now = new Date('2026-11-17T10:00:00.000Z');
    // The days travelled make recalls due; they are not a return after a pause (V07), so this instance's pause is beyond them.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) }, limits: { significantPauseHours: 24 * 3650 } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `${providerUrl}\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [
      ['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'],
      ['tutor', 'tutor'], ['continuity_summary', 'summary'],
    ] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }
  }, 180_000);

  afterEach(async () => {
    await environment?.close();
    environment = undefined;
  }, 60_000);

  afterAll(async () => {
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  });

  it('durante la prova il Tutor tace e il chiarimento resta isolato; la richiesta di studiare passa allo studio senza completare le review residue', async () => {
    const projectId = await projectWithDueReviews('Prove e studio');
    const callsBeforeStart = tutorToolCalls.length;
    const { sessionId, reviewId } = await startReview(projectId);
    const planAtStart = await reviewPlan();
    const plannedTargets = planAtStart.sessions.find((entry) => entry.sessionId === sessionId)!.targetIds;
    expect(plannedTargets).toHaveLength(2);
    const exercise = await openReviewExercise(projectId, sessionId);
    expect(exercise.targetId).toBe(plannedTargets[0]);

    // Silenzio ordinario: la somministrazione non apre un turno del Tutor e un messaggio a prova aperta è rifiutato.
    const during = await client.getProject(projectId);
    expect(tutorToolCalls.length).toBe(callsBeforeStart);
    expect((during.conversation?.entries ?? []).filter((entry) => entry.author === 'tutor')).toEqual([]);
    await expect(client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: during.focus.activationVersion, text: 'Aiutami.' }))
      .rejects.toMatchObject({ code: 'conflict', details: { conflictType: 'exercise_answer_required' } });

    // Chiarimento isolato: un solo explain sul testo, la prova resta la stessa con la bozza intatta, la conversazione non cambia.
    const entriesBefore = (during.conversation?.entries ?? []).map((entry) => entry.entryId);
    const draft = 'LEFT';
    tutorScript.push(tutorExplain('La tabella di sinistra è quella scritta prima della JOIN.'));
    await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId: exercise.exerciseId, question: 'Quale tabella è quella di sinistra?', draft });
    await expect.poll(async () => (await client.getExercise(projectId, exercise.exerciseId)).clarifications?.[0]?.status ?? null, { timeout: 60_000 }).toBe('explained');
    expect(await client.getExercise(projectId, exercise.exerciseId)).toMatchObject({ exerciseId: exercise.exerciseId, phase: 'awaiting_answer', draft });
    const clarified = await client.getProject(projectId);
    expect((clarified.conversation?.entries ?? []).map((entry) => entry.entryId)).toEqual(entriesBefore);
    expect(exercisesInSession(clarified, sessionId).map((entry) => entry.exerciseId)).toEqual([exercise.exerciseId]);
    expect(clarified.review).toMatchObject({ reviewId, status: 'started', currentExerciseId: exercise.exerciseId });
    expect((await reviewPlan()).version).toBe(planAtStart.version);
    expect(planItems(await reviewPlan(), projectId)).toEqual(planItems(planAtStart, projectId));

    await answerExercise(projectId, exercise.exerciseId, true);

    // Fra le prove il learner chiede esplicitamente di studiare: il codice lo riconosce senza il Tutor e usa il passaggio previsto.
    const beforeSwitch = await client.getProject(projectId);
    const memoryBeforeSwitch = await memoryOf(projectId);
    const planBeforeSwitch = await reviewPlan();
    const exerciseIdsBeforeSwitch = (beforeSwitch.exercises ?? []).map((entry) => entry.exerciseId);
    const reviewNode = beforeSwitch.focus.sessions.find((session) => session.sessionId === sessionId)!.nodeId;
    const calls = tutorToolCalls.length;
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: beforeSwitch.focus.activationVersion, text: 'Voglio studiare questo nodo' });
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.asOfSeq > receipt.seq && snapshot.conversation?.status === 'idle' ? snapshot.conversation.nextStep?.reason ?? null : null;
    }, { timeout: 60_000 }).toBe('learner_request');
    expect(tutorToolCalls).toHaveLength(calls);
    const proposed = await client.getProject(projectId);
    await client.nextNode(projectId, { commandId: newCommandId(), expectedActivationVersion: proposed.focus.activationVersion });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: proposed.focus.activationVersion, nodeId: reviewNode, access: 'learner_request' });
    await waitForEvent(projectId, proposed.asOfSeq, 'session_switched');

    const switched = await client.getProject(projectId);
    expect(switched.focus.sessions.find((session) => session.sessionId === switched.focus.activeSessionId)).toMatchObject({ nodeId: reviewNode, kind: 'study', status: 'active' });
    expect(switched.focus.sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ kind: 'review', status: 'suspended' });
    expect(switched.review).toMatchObject({ reviewId, status: 'started', endReason: null });
    expect(switched.review!.items.filter((item) => item.state === 'pending').map((item) => item.targetId)).toEqual([plannedTargets[1]]);
    expect((await allEvents(projectId)).filter((event) => event.type === 'review_completed' && event.refs.reviewId === reviewId)).toEqual([]);
    expect((switched.exercises ?? []).map((entry) => entry.exerciseId)).toEqual(exerciseIdsBeforeSwitch);
    // La scadenza FSRS resta quella della memoria; il piano conserva la review residua come proposta, non come esito.
    expect(await memoryOf(projectId)).toEqual(memoryBeforeSwitch);
    expect(planItems(await reviewPlan(), projectId)).toEqual(planItems(planBeforeSwitch, projectId));
    expect((await reviewPlan()).sessions.find((entry) => entry.sessionId === sessionId)?.status).not.toBe('completed');
  }, 600_000);

  it('lasciata per studiare con una difficoltà in sospeso, la review riprende dopo un riavvio con gli stessi ID e senza nuova somministrazione', async () => {
    const projectId = await projectWithDueReviews('Ripresa della review');
    const { sessionId, reviewId } = await startReview(projectId);
    const first = await openReviewExercise(projectId, sessionId);
    await answerExercise(projectId, first.exerciseId, false);
    await tutorTurn(projectId, sessionId, 'Perché la mia risposta non va?', [tutorExplain('La INNER JOIN scarta le righe senza corrispondenza.')]);
    const second = await nextReview(projectId, sessionId);
    await submitAnswer(projectId, second.exerciseId, true);

    const beforeLeave = await client.getProject(projectId);
    const conversationBeforeLeave = (beforeLeave.conversation?.entries ?? []).map((entry) => entry.entryId);
    expect(conversationBeforeLeave.length).toBeGreaterThan(0);
    const memoryBeforeLeave = await memoryOf(projectId);
    const planBeforeLeave = await reviewPlan();
    const administeredBeforeLeave = (await allEvents(projectId)).filter((event) => event.type === 'exercise_administered').length;
    const reviewNode = beforeLeave.focus.sessions.find((session) => session.sessionId === sessionId)!.nodeId;

    // «Studia questo nodo»: il passaggio atomico; una risposta in attesa della difficoltà non lo blocca e resta com'è.
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: beforeLeave.focus.activationVersion, nodeId: reviewNode, access: 'learner_request' });
    const away = await client.getProject(projectId);
    expect(away.focus.sessions.find((session) => session.sessionId === away.focus.activeSessionId)).toMatchObject({ kind: 'study', status: 'active' });
    expect(away.review).toMatchObject({ reviewId, sessionId, status: 'started', endReason: null });

    await travel(0);

    // Ritorno: la stessa sessione e la stessa review, la stessa conversazione e le stesse attività, nessuna nuova prova.
    const beforeReturn = await client.getProject(projectId);
    const reopened = await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: (await reviewPlan()).version });
    expect(reopened.refs).toMatchObject({ sessionId, reviewId });
    await waitForEvent(projectId, beforeReturn.asOfSeq, 'session_switched');
    const back = await client.getProject(projectId);
    expect(back.focus.activeSessionId).toBe(sessionId);
    expect((back.conversation?.entries ?? []).map((entry) => entry.entryId).slice(0, conversationBeforeLeave.length)).toEqual(conversationBeforeLeave);
    expect(exercisesInSession(back, sessionId).map((entry) => entry.exerciseId)).toEqual([first.exerciseId, second.exerciseId]);
    expect(await client.getExercise(projectId, second.exerciseId)).toMatchObject({ exerciseId: second.exerciseId, phase: 'difficulty_pending' });
    expect((await allEvents(projectId)).filter((event) => event.type === 'exercise_administered')).toHaveLength(administeredBeforeLeave);
    expect(back.review).toMatchObject({ reviewId, sessionId, status: 'started', currentExerciseId: second.exerciseId });
    expect(await memoryOf(projectId)).toEqual(memoryBeforeLeave);
    expect(planItems(await reviewPlan(), projectId)).toEqual(planItems(planBeforeLeave, projectId));

    // L'attività interrotta riprende dove era; la review si chiude solo con «Prossimo ripasso».
    await closeDifficulty(projectId, second.exerciseId);
    const open = (await client.getProject(projectId)).review!;
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId, expectedVersion: open.version });
    expect((await client.getProject(projectId)).review).toMatchObject({ reviewId, status: 'completed', endReason: 'plan_completed' });
  }, 600_000);
});

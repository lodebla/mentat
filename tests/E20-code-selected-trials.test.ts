// E20: trials the code chooses (test-out, review) after two non-pass outcomes, through the public API with Postgres, web, worker, an
// injected clock and a controlled provider (the model boundary). The offer of a running test-out («Spiegami di nuovo questo») is a
// confirmed fact before the third trial and changes nothing of the trial, the plan or the memory; ignoring it answers the trial as
// usual, choosing it makes the Tutor explain without evaluating. A review keeps proposing its planned trial (the Tutor's block never
// applies) and an interruption becomes no outcome, no completion; a pretest stopped on an unanswered question classifies nothing.
// The worker reads project snapshots without starting the web runtime in its own process (no second Tutor-turn listener), and a
// test-out whose pending question ends without an item records the offer as a fact before the next trial.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ReviewPlan = {
  version: number;
  budgetSeconds: number;
  timeZone: string;
  totalEstimatedSeconds: number;
  projects: { projectId: string; items: { targetId: string; estimatedDurationSeconds: number; reason: string }[] }[];
};

const DAY = 86_400_000;
const performanceId = crypto.randomUUID();
let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
let targets = [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }];
// Drafts follow the requested level (multiple choice at L1, completion at L2, open at L3) when set; otherwise every draft is an L2 completion.
let levelAwareItems = false;
// The L3 drafts of ta are held until the test releases them, then answered with an item of the wrong level (the preparation fails).
let holdingL3 = true;
const heldL3: (() => void)[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const trialItem = (targetId: string, sequence: number) => ({
  itemId: `e20-${targetId}-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 45,
  version: 1, status: 'draft', level: 2, memoryMeasurement: 'recall', type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
  ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
});

const levelItem = (targetId: string, level: number, sequence: number) => level === 3
  ? { itemId: `e20-${targetId}-l3-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate', level: 3,
      type: 'open_short', prompt: `Spiega il caso ${sequence}.`, referenceAnswer: 'Conserva le righe della tabella sinistra.',
      evaluation: { criteria: [{ id: 'c1', text: 'Conserva le righe di sinistra' }, { id: 'c2', text: 'Gestisce le righe senza corrispondenza' }] },
      estimatedDurationSeconds: 90, version: 1, status: 'draft' }
  : level === 2
    ? { itemId: `e20-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `e20-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
        estimatedDurationSeconds: 30, version: 1, status: 'draft' };

/** A pretest probe: one short open question at level 2. */
const probeItem = (targetId: string, sequence: number) => ({
  itemId: `e20-${targetId}-probe-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', level: 2,
  type: 'open_short', prompt: `Che cosa succede alle righe senza corrispondenza? (${sequence})`, referenceAnswer: 'Restano, con NULL a destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Dice che restano', measurement: 'recall' }, { id: 'c2', text: 'Nomina i NULL', measurement: 'recall' }] },
  estimatedDurationSeconds: 40, version: 1, status: 'draft',
});

async function allEvents(projectId: string): Promise<ProjectEvent[]> {
  const events: ProjectEvent[] = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(projectId, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

const evaluated = async (projectId: string) => (await allEvents(projectId)).flatMap((event) => event.type === 'exercise_evaluation_completed' ? [event.refs.exerciseId] : []);
const progressOf = (snapshot: ProjectSnapshot, targetId: string) =>
  (snapshot.learning as { projections?: { targets?: { targetId: string; progress: string }[] } } | undefined)?.projections?.targets?.find((target) => target.targetId === targetId)?.progress;
const evaluationViews = (snapshot: ProjectSnapshot) => (snapshot.exercises ?? []).flatMap((exercise) =>
  exercise.phase === 'evaluated' ? [{ exerciseId: exercise.exerciseId, evidenceId: exercise.evidence.evidenceId, outcome: exercise.evidence.outcome }] : []);

async function reviewPlan(): Promise<ReviewPlan> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
  expect(response.status).toBe(200);
  return await response.json() as ReviewPlan;
}

/** The memory read at the last sequence; the sequence itself is left out, because the facts the test provokes move it. */
async function memoryOf(projectId: string): Promise<unknown> {
  const lastSeq = Math.max(0, ...(await allEvents(projectId)).map((event) => event.seq));
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/memory?atSeq=${lastSeq}`);
  expect(response.status).toBe(200);
  const memory = await response.json() as Record<string, unknown>;
  delete memory.atSeq;
  return memory;
}

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'e20-trials@example.test', password: 'a-long-e20-password' });
}

async function createWithRoadmap(topic: string, structure: typeof targets): Promise<string> {
  targets = structure;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
  return projectId;
}

async function approvedProject(topic: string, structure: typeof targets): Promise<string> {
  const projectId = await createWithRoadmap(topic, structure);
  await expect.poll(async () => {
    const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  return projectId;
}

async function answer(projectId: string, exerciseId: string, correct: boolean): Promise<string> {
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
  await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
  const view = await client.getExercise(projectId, exerciseId) as Extract<ExerciseView, { phase: 'evaluated' }>;
  return view.evidence.outcome;
}

/** Waits for a new open trial of the running test-out. */
async function testOutTrial(projectId: string, previous: readonly string[]): Promise<ExerciseView> {
  await expect.poll(async () => {
    const id = (await client.getProject(projectId)).testOut?.currentExerciseId;
    return Boolean(id && !previous.includes(id));
  }, { timeout: 60_000 }).toBe(true);
  return client.getExercise(projectId, (await client.getProject(projectId)).testOut!.currentExerciseId!);
}

/** One whole test-out of «joins»: each target in order, answered as `outcomes` says. */
async function testOut(projectId: string, outcomes: Record<string, boolean>): Promise<void> {
  const seen = ((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
  await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
  for (let index = 0; index < Object.keys(outcomes).length; index++) {
    if (index > 0) await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    const trial = await testOutTrial(projectId, seen);
    expect(trial).toMatchObject({ targetRevision: '1', sessionId: null, item: { level: 2 } });
    seen.push(trial.exerciseId);
    expect(await answer(projectId, trial.exerciseId, outcomes[trial.targetId]!)).toBe(outcomes[trial.targetId] ? 'pass' : 'fail');
  }
  await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
}

async function pretestQuestion(projectId: string, previous: readonly string[] = []): Promise<ExerciseView> {
  await expect.poll(async () => {
    const exerciseId = (await client.getProject(projectId)).pretest?.currentExerciseId;
    return Boolean(exerciseId && !previous.includes(exerciseId));
  }, { timeout: 60_000 }).toBe(true);
  return client.getExercise(projectId, (await client.getProject(projectId)).pretest!.currentExerciseId!);
}

describe('E20: trials chosen by the code after two non-pass outcomes', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')?.content;
        const text = typeof content === 'string' ? content : content?.map((part) => part.text ?? '').join('') ?? '';
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision' ? JSON.parse(text) as { targetId?: string; level?: number; difficultyBand?: string; maxDurationSeconds?: number; concept?: object; draft?: object } : {};
        const reply = (output: unknown) => {
          response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
          response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
          response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
          response.end('data: [DONE]\n\n');
        };
        if (input.model === 'tutor') {
          // The only Tutor turn of the file answers «Spiegami di nuovo questo»: an explanation, never an evaluation.
          name = 'explain';
          reply({ conceptId: 'joins', intent: 'Spiegare di nuovo il target senza valutare', presentation: { message: 'Una LEFT JOIN conserva tutte le righe della tabella di sinistra.' } });
          return;
        }
        if (name === 'submit_exercise_draft' && preparation.targetId === 'ta' && preparation.level === 3) {
          const wrongLevel = () => reply({ item: { ...levelItem('ta', 2, ++generated), level: 2 } });
          if (holdingL3) heldL3.push(wrongLevel);
          else wrongLevel();
          return;
        }
        const targetId = preparation.targetId ?? 't1';
        reply(name === 'propose_roadmap'
          ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
          : name === 'submit_exercise_draft'
            // A pretest probe (it comes with its concept) is a short open question in the band it asks (easy).
            ? { item: preparation.concept ? { ...probeItem(targetId, ++generated), difficultyBand: preparation.difficultyBand ?? 'easy' }
              : levelAwareItems || targetId === 'ta' || targetId === 'tb' ? levelItem(targetId, preparation.level ?? 2, ++generated) : trialItem(targetId, ++generated) }
          : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
          : name === 'submit_verdict' ? { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] }
          : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e20-trials@example.test', password: 'a-long-e20-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    holdingL3 = false;
    for (const release of heldL3.splice(0)) release();
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  // First in the file: the plan is compared whole, across every project of the account.
  it('offers the explanation after two non-passes without touching trial, plan or memory; ignoring it answers the trial, choosing it makes the Tutor explain without evaluating', async () => {
    levelAwareItems = true;
    const projectId = await approvedProject('Offerta prima del terzo test-out', [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }]);
    await expect.poll(async () => (await client.getProject(projectId)).pretest?.status, { timeout: 60_000 }).toBe('offered');

    // A correct L2 answer (after a valid L1 pass) makes the target eligible for the review plan; after the simulated time the target stays
    // proposed even when the code repeats the check with two non-pass outcomes.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 't1', at: now });
    const seedId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    expect(await client.getExercise(projectId, seedId)).toMatchObject({ phase: 'awaiting_answer', targetId: 't1', sessionId: null, item: { level: 2 } });
    expect(await answer(projectId, seedId, true)).toBe('pass');
    await travel(10);
    await testOut(projectId, { t1: false });
    await testOut(projectId, { t1: false });
    await travel(10);

    const beforeOffer = await client.getProject(projectId);
    const planBeforeOffer = await reviewPlan();
    expect(planBeforeOffer.projects.filter((entry) => entry.projectId === projectId).flatMap((entry) => entry.items).some((item) => item.targetId === 't1')).toBe(true);
    const memoryBeforeOffer = await memoryOf(projectId);
    const evaluationsBeforeOffer = await evaluated(projectId);
    const exerciseIdsBeforeOffer = (beforeOffer.exercises ?? []).map((exercise) => exercise.exerciseId);
    const classificationsBeforeOffer = beforeOffer.pretest?.classifications ?? {};

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.explainAgain, { timeout: 60_000 })
      .toMatchObject({ label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 });
    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({
      status: 'running', currentExerciseId: null, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 },
      targets: [{ targetId: 't1', targetRevision: '1', requiredLevel: 2, exerciseId: null, outcome: null }],
    });
    expect((offered.exercises ?? []).map((exercise) => exercise.exerciseId)).toEqual(exerciseIdsBeforeOffer);
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeOffer);
    expect(offered.pretest?.classifications ?? {}).toEqual(classificationsBeforeOffer);
    expect(await reviewPlan()).toEqual(planBeforeOffer);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);

    // Ignoring the offer opens the planned trial, without evaluating it, completing the test-out or classifying the node.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    const third = await testOutTrial(projectId, []);
    expect(third).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, item: { level: 2 } });
    const afterIgnore = await client.getProject(projectId);
    expect(afterIgnore.testOut).toMatchObject({ status: 'running', currentExerciseId: third.exerciseId, explainAgain: null });
    expect((afterIgnore.exercises ?? []).map((exercise) => exercise.exerciseId)).toHaveLength(exerciseIdsBeforeOffer.length + 1);
    expect(evaluationViews(afterIgnore)).toEqual(evaluationViews(beforeOffer));
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeOffer);
    expect(afterIgnore.pretest?.classifications ?? {}).toEqual(classificationsBeforeOffer);
    // V03 keeps a target engaged in an open trial out of the plan, so the trial the learner asked for takes t1 out of today's queue; the
    // offer did not (asserted above) and nothing else of the plan moves: every other item of every project stays as it was, in order.
    const planWhileOpen = await reviewPlan();
    const itemsBesides = (plan: ReviewPlan, excluded: string | null) => plan.projects.flatMap((entry) => entry.items
      .filter((item) => !(entry.projectId === projectId && item.targetId === excluded))
      .map((item) => ({ projectId: entry.projectId, ...item })));
    expect({ budgetSeconds: planWhileOpen.budgetSeconds, timeZone: planWhileOpen.timeZone }).toEqual({ budgetSeconds: planBeforeOffer.budgetSeconds, timeZone: planBeforeOffer.timeZone });
    expect(itemsBesides(planWhileOpen, null).filter((item) => item.projectId === projectId).map((item) => item.targetId)).not.toContain('t1');
    expect(itemsBesides(planWhileOpen, 't1')).toEqual(itemsBesides(planBeforeOffer, 't1'));
    expect(await memoryOf(projectId)).toEqual(memoryBeforeOffer);

    // The third answer is graded as usual; the consecutive non-pass offers the explanation again before the next trial.
    expect(await answer(projectId, third.exerciseId, false)).toBe('fail');
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
    await travel(10);

    const beforeChoice = await client.getProject(projectId);
    const planBeforeChoice = await reviewPlan();
    const memoryBeforeChoice = await memoryOf(projectId);
    const evaluationsBeforeChoice = await evaluated(projectId);
    const exerciseIdsBeforeChoice = (beforeChoice.exercises ?? []).map((exercise) => exercise.exerciseId);
    const classificationsBeforeChoice = beforeChoice.pretest?.classifications ?? {};

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.explainAgain, { timeout: 60_000 })
      .toMatchObject({ label: 'Spiegami di nuovo questo', targetId: 't1', targetRevision: '1', level: 2 });
    const offeredForChoice = await client.getProject(projectId);
    expect(offeredForChoice.testOut).toMatchObject({ status: 'running', currentExerciseId: null });
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeChoice);
    expect(offeredForChoice.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);
    expect(await reviewPlan()).toEqual(planBeforeChoice);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeChoice);

    // Choosing the offer reuses the conversation: the Tutor explains, but neither evaluates nor administers trials.
    const activation = await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: offeredForChoice.focus.activationVersion, nodeId: 'joins' });
    const focused = await client.getProject(projectId);
    await client.sendTutorMessage(projectId, {
      commandId: newCommandId(), sessionId: activation.refs.sessionId!, expectedActivationVersion: focused.focus.activationVersion,
      text: 'Spiegami di nuovo questo.', explainAgain: offeredForChoice.testOut!.explainAgain!,
    });
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return snapshot.conversation?.status === 'idle' && snapshot.conversation.entries.some((entry) => entry.author === 'tutor' && entry.action === 'explain');
    }, { timeout: 60_000 }).toBe(true);
    const afterChoice = await client.getProject(projectId);
    expect(afterChoice.conversation?.entries.filter((entry) => entry.author === 'tutor').map((entry) => entry.action)).toEqual(['explain']);
    expect(afterChoice.testOut).toMatchObject({ status: 'running', currentExerciseId: null });
    expect((afterChoice.exercises ?? []).map((exercise) => exercise.exerciseId)).toEqual(exerciseIdsBeforeChoice);
    expect(evaluationViews(afterChoice)).toEqual(evaluationViews(beforeChoice));
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeChoice);
    expect(afterChoice.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);
    expect(await reviewPlan()).toEqual(planBeforeChoice);
    expect(await memoryOf(projectId)).toEqual(memoryBeforeChoice);

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    const fourth = await testOutTrial(projectId, []);
    const afterExplanationTrial = await client.getProject(projectId);
    expect(afterExplanationTrial.testOut).toMatchObject({ status: 'running', currentExerciseId: fourth.exerciseId, explainAgain: null });
    expect(evaluationViews(afterExplanationTrial)).toEqual(evaluationViews(beforeChoice));
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeChoice);
    expect(afterExplanationTrial.pretest?.classifications ?? {}).toEqual(classificationsBeforeChoice);
    expect(await answer(projectId, fourth.exerciseId, true)).toBe('pass');
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
    levelAwareItems = false;
  }, 900_000);

  it('records the offer as a fact after an evaluation, before the third trial of a running test-out, and ignoring it answers the trial', async () => {
    const projectId = await approvedProject('Offerta a metà test-out', [
      { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
      { id: 't2', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
    ]);
    await testOut(projectId, { t1: true, t2: false });
    await testOut(projectId, { t1: true, t2: false });

    // A new test-out starts from t1 (no offer for it); its evaluation leaves t2 next, after two non-pass outcomes.
    const seen = ((await client.getProject(projectId)).exercises ?? []).map(({ exerciseId }) => exerciseId);
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    const first = await testOutTrial(projectId, seen);
    expect(first.targetId).toBe('t1');
    expect((await client.getProject(projectId)).testOut?.explainAgain).toBeNull();
    expect(await answer(projectId, first.exerciseId, true)).toBe('pass');

    await expect.poll(async () => (await allEvents(projectId)).some((event) => event.type === 'test_out_explain_again_offered'), { timeout: 60_000 }).toBe(true);
    const offerFact = (await allEvents(projectId)).find((event) => event.type === 'test_out_explain_again_offered')!;
    expect(offerFact.data).toMatchObject({ status: 'running', explainAgain: { label: 'Spiegami di nuovo questo', targetId: 't2', targetRevision: '1', level: 2 } });
    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({ status: 'running', explainAgain: { targetId: 't2', level: 2 } });
    expect(offered.testOut!.targets.find((target) => target.targetId === 't2')).toMatchObject({ exerciseId: null, outcome: null });
    const evaluationsBefore = await evaluated(projectId);

    // Ignoring the offer: the planned trial opens, the offer goes away while it is open, and the answer is graded as any other.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    const third = await testOutTrial(projectId, [...seen, first.exerciseId]);
    expect(third).toMatchObject({ targetId: 't2', phase: 'awaiting_answer', sessionId: null, item: { level: 2 } });
    expect((await client.getProject(projectId)).testOut?.explainAgain).toBeNull();
    expect(await evaluated(projectId)).toEqual(evaluationsBefore);
    const administered = (await allEvents(projectId)).find((event) => event.type === 'exercise_administered' && event.refs.exerciseId === third.exerciseId)!;
    expect(offerFact.seq).toBeLessThan(administered.seq);

    expect(await answer(projectId, third.exerciseId, false)).toBe('fail');
    await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
    const concluded = await client.getProject(projectId);
    expect(concluded.testOut).toMatchObject({ conclusionReason: 'exhausted', explainAgain: null });
    expect(progressOf(concluded, 't2')).not.toBe('learned');
  }, 900_000);

  it('a review keeps proposing its planned trial after two non-pass outcomes, and an interruption becomes no outcome and no completion', async () => {
    const projectId = await approvedProject('Review dopo due errori', [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }]);
    await testOut(projectId, { t1: true });
    await travel(10);
    await testOut(projectId, { t1: false });
    await testOut(projectId, { t1: false });
    await travel(10);

    const plan = await reviewPlan();
    expect(plan.projects.find((entry) => entry.projectId === projectId)?.items.map(({ targetId }) => targetId)).toEqual(['t1']);
    const evaluationsBefore = await evaluated(projectId);

    // The Tutor's block does not apply: the review keeps the planned third trial. Since V05 it waits behind «Spiegami di nuovo questo»,
    // which «Prossimo ripasso» ignores: the planned trial is presented as is, nothing skipped or graded.
    const started = await client.startReview(projectId, { commandId: newCommandId(), expectedPlanVersion: plan.version });
    expect(started.refs.exerciseId).toBeUndefined();
    const offered = await client.getProject(projectId);
    expect(offered.review).toMatchObject({ status: 'started', position: 0, currentExerciseId: null, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 't1', level: 2 } });
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId: started.refs.reviewId!, expectedVersion: offered.review!.version });
    const presented = await client.getProject(projectId);
    expect(presented.review).toMatchObject({ explainAgain: null });
    const exerciseId = presented.review!.currentExerciseId!;
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ targetId: 't1', phase: 'awaiting_answer', item: { level: 2 } });

    // Leaving the trial unanswered across a day is no outcome: no evaluation, no completed review, the plan item still to do.
    await travel(1);
    const interrupted = await client.getProject(projectId);
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await evaluated(projectId)).toEqual(evaluationsBefore);
    expect(interrupted.review).toMatchObject({ status: 'started', currentExerciseId: exerciseId, endReason: null });
    expect(interrupted.review!.items.map(({ targetId, state }) => [targetId, state])).toEqual([['t1', 'current']]);
    expect((await allEvents(projectId)).filter((event) => event.type === 'review_completed')).toEqual([]);

    // Answering it later is graded as usual and only then the review can close.
    expect(await answer(projectId, exerciseId, true)).toBe('pass');
    await client.nextReview(projectId, { commandId: newCommandId(), reviewId: started.refs.reviewId!, expectedVersion: (await client.getProject(projectId)).review!.version });
    expect((await client.getProject(projectId)).review).toMatchObject({ status: 'completed', endReason: 'plan_completed' });
  }, 900_000);

  it('stopping a pretest on an unanswered question creates no outcome nor classification, and the target is asked again', async () => {
    levelAwareItems = true;
    const projectId = await approvedProject('Pretest interrotto prima della risposta', [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }]);
    await expect.poll(async () => (await client.getProject(projectId)).pretest?.status, { timeout: 60_000 }).toBe('offered');

    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const first = await pretestQuestion(projectId);
    expect(first).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, phase: 'awaiting_answer', item: { level: 2 } });

    const evaluationsBeforeStop = await evaluated(projectId);
    await client.stopPretest(projectId, { commandId: newCommandId() });
    await expect.poll(async () => {
      const pretest = (await client.getProject(projectId)).pretest;
      return pretest?.status === 'concluded' && pretest.conclusionReason === 'stopped';
    }, { timeout: 60_000 }).toBe(true);

    const stopped = await client.getProject(projectId);
    expect(stopped.pretest).toMatchObject({ status: 'concluded', conclusionReason: 'stopped', answered: 0, currentExerciseId: null });
    expect(stopped.pretest?.classifications.t1).toBeUndefined();
    expect(await client.getExercise(projectId, first.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeStop);

    await client.choosePretest(projectId, { commandId: newCommandId(), choice: 'start' });
    const repeated = await pretestQuestion(projectId, [first.exerciseId]);
    expect(repeated.exerciseId).not.toBe(first.exerciseId);
    expect(repeated).toMatchObject({ targetId: 't1', targetRevision: '1', sessionId: null, phase: 'awaiting_answer', item: { level: 2 } });

    const resumed = await client.getProject(projectId);
    expect(resumed.pretest).toMatchObject({ status: 'running', answered: 0, currentExerciseId: repeated.exerciseId });
    expect(resumed.pretest?.classifications.t1).toBeUndefined();
    expect(await client.getExercise(projectId, first.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await client.getExercise(projectId, repeated.exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    expect(await evaluated(projectId)).toEqual(evaluationsBeforeStop);
    levelAwareItems = false;
  }, 300_000);

  it('the worker reads snapshots without a web runtime of its own, and a question ending without an item records the offer before the next trial', async () => {
    const projectId = await createWithRoadmap('Offerta dopo una preparazione senza item', [
      { id: 'ta', conceptId: 'joins', revision: '1', statement: 'Applicare una join', requiredLevel: 3 },
      { id: 'tb', conceptId: 'joins', revision: '1', statement: 'Riconoscere una LEFT JOIN', requiredLevel: 2 },
    ]);
    // Every pool preparation completes in the worker, which reads the project snapshot to publish it; only ta at L3 is held.
    await expect.poll(async () => {
      const preparations = (await client.getProject(projectId)).exercisePreparations ?? [];
      return preparations.some((entry) => entry.targetId === 'tb' && entry.level === 2 && entry.status === 'admitted')
        && preparations.every((entry) => entry.status !== 'pending' || (entry.targetId === 'ta' && entry.level === 3));
    }, { timeout: 120_000 }).toBe(true);

    // Only the web process listens for Tutor turns: the worker did not start a web runtime to read the snapshot. pg_stat_activity shows
    // a connection's last command only: the runtime's listener ends with one of its `LISTEN mentat_…` (the account stream after F22).
    const listeners = await database.pool.query<{ count: number }>(
      "SELECT count(*)::int AS count FROM pg_stat_activity WHERE datname = current_database() AND query LIKE 'LISTEN mentat\\_%'",
    );
    expect(listeners.rows[0]!.count).toBe(1);

    // Two direct L2 checks of tb chosen by the code (after a valid L1 pass), both not passed.
    await seedStudyPass(environment.databaseUrl, { projectId, targetId: 'tb', at: now });
    for (let index = 0; index < 2; index++) {
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 'tb' });
      expect(await answer(projectId, exerciseId, false)).toBe('fail');
    }

    // The test-out asks ta first, at its requiredLevel 3: the question waits for the held pool preparation.
    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins' });
    expect((await client.getProject(projectId)).testOut).toMatchObject({ status: 'running', preparing: true, explainAgain: null });
    await expect.poll(() => heldL3.length, { timeout: 60_000 }).toBeGreaterThan(0);
    holdingL3 = false;
    for (const release of heldL3.splice(0)) release();

    // The preparation ends without an item: ta gets no outcome, and the offer for tb is a fact before its third trial.
    await expect.poll(async () => (await allEvents(projectId)).some((event) => event.type === 'test_out_explain_again_offered'), { timeout: 120_000 }).toBe(true);
    const offerFact = (await allEvents(projectId)).find((event) => event.type === 'test_out_explain_again_offered')!;
    expect(offerFact.data).toMatchObject({ status: 'running', preparing: false, explainAgain: { label: 'Spiegami di nuovo questo', targetId: 'tb', targetRevision: '1', level: 2 } });
    const offered = await client.getProject(projectId);
    expect(offered.testOut).toMatchObject({ status: 'running', explainAgain: { targetId: 'tb' } });
    expect(offered.testOut!.targets).toEqual([
      expect.objectContaining({ targetId: 'ta', exerciseId: null, outcome: null }),
      expect.objectContaining({ targetId: 'tb', exerciseId: null, outcome: null }),
    ]);

    await client.requestTestOut(projectId, { commandId: newCommandId(), conceptId: 'joins', next: true });
    const third = await testOutTrial(projectId, []);
    expect(third).toMatchObject({ targetId: 'tb', phase: 'awaiting_answer', sessionId: null, item: { level: 2 } });
    const administered = (await allEvents(projectId)).find((event) => event.type === 'exercise_administered' && event.refs.exerciseId === third.exerciseId)!;
    expect(offerFact.seq).toBeLessThan(administered.seq);
  }, 600_000);
});

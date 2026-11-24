// E20: trials the code chooses (test-out, review) after two non-pass outcomes, through the public API with Postgres, web, worker and an
// injected clock. The offer of a running test-out is a confirmed fact before the third trial; ignoring it answers the trial as usual.
// A review keeps proposing its planned trial (the Tutor's block never applies) and an interruption becomes no outcome, no completion.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ExerciseView, ProjectEvent, ProjectSnapshot } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
const performanceId = crypto.randomUUID();
let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
let targets = [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const itemFor = (targetId: string, sequence: number) => ({
  itemId: `e20-${targetId}-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 45,
  version: 1, status: 'draft', level: 2, memoryMeasurement: 'recall', type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
  ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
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

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'e20-trials@example.test', password: 'a-long-e20-password' });
}

async function approvedProject(topic: string, structure: typeof targets): Promise<string> {
  targets = structure;
  const { projectId } = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
  await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 30_000 }).toBe('ready');
  await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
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
    seen.push(trial.exerciseId);
    expect(await answer(projectId, trial.exerciseId, outcomes[trial.targetId]!)).toBe(outcomes[trial.targetId] ? 'pass' : 'fail');
  }
  await expect.poll(async () => (await client.getProject(projectId)).testOut?.status, { timeout: 60_000 }).toBe('concluded');
}

describe('E20: trials chosen by the code after two non-pass outcomes', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => { body += chunk; });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')?.content;
        const text = typeof content === 'string' ? content : content?.map((part) => part.text ?? '').join('') ?? '';
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision' ? JSON.parse(text) as { targetId?: string; draft?: object } : {};
        const output = name === 'propose_roadmap'
          ? { version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }], targets, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }] }
          : name === 'submit_exercise_draft' ? { item: itemFor(preparation.targetId ?? 't1', ++generated) }
          : name === 'submit_solver_feedback' ? { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false }
          : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date(now) } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e20-trials@example.test', password: 'a-long-e20-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server?.listening) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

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

    const planResponse = await authenticatedFetch(`${environment.baseUrl}/api/review-plan`);
    const plan = await planResponse.json() as { version: number; projects: { projectId: string; items: { targetId: string }[] }[] };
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
});

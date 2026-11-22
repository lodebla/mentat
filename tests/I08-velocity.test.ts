// I08: learning speed through the public API. An easy target is learned, a hard one stays «in corso» with its real attempts, and a roadmap
// patch that splits the concept and adds targets keeps the hard case and says the counts are no longer directly comparable.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PersonalProgressReading } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
let nextPatch: object = {};
// The services read a fixed clock: the project is created on 5 January and its roadmap is approved the day after.
let now = new Date('2026-01-05T09:00:00.000Z');
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// The generator returns a valid item for whatever target and level it is asked for: L1 multiple choice, L2 completion.
let generated = 0;
const itemFor = (targetId: string, level: number) => {
  generated += 1;
  return level === 1
    ? { itemId: `i08-${targetId}-l1-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
        level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
    : { itemId: `i08-${targetId}-l2-${generated}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
        level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${generated})`,
        ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
};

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

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
}

async function reading(id: string, query = ''): Promise<PersonalProgressReading> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/progress-reading${query}`);
  expect(response.status).toBe(200);
  return await response.json() as PersonalProgressReading;
}

/** Answers the open exercise on the target, closes its perceived difficulty, waits for the evaluation and returns the exercise. */
async function answer(id: string, targetId: string, correct: boolean): Promise<string> {
  const snapshot = await eventually(() => client.getProject(id), (value) => (value.exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer'), `No open exercise on ${targetId}.`, 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: correct ? 'LEFT JOIN' : 'INNER JOIN' }] } } });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', `The answer on ${targetId} was not accepted.`);
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', `The answer on ${targetId} was not evaluated.`);
  expect(evaluated).toMatchObject({ evidence: { outcome: correct ? 'pass' : 'fail' } });
  return exerciseId;
}

/** A new project of the account, with the roadmap of the controlled generator proposed and not yet approved. */
async function proposedProject(topic: string): Promise<{ id: string; roadmapVersion: number }> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  return { id, roadmapVersion: proposed.roadmap!.version };
}

describe('I08: learning speed keeps the hard cases and does not read a fragmentation as an improvement', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { type: string; text?: string }[] }[] };
        const name = input.tools[0]!.function.name;
        const content = input.messages.findLast((message) => message.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { targetId?: string; level?: number; difficultyBand?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (name === 'submit_exercise_draft') output = { item: { ...itemFor(preparation.targetId ?? 't1', preparation.level ?? 2), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i08@example.test', password: 'a-long-i08-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const proposed = await proposedProject('SQL');
    projectId = proposed.id;
    await travel(1);
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmapVersion });
    await eventually(() => client.getProject(projectId), (snapshot) => ['t1', 't2'].every((targetId) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted')), 'L2 items were not prepared.', 120_000);
    // t1 is learned at the first attempt; t2 fails.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 })).status).toBe('completed');
    await answer(projectId, 't1', true);
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 })).status).toBe('completed');
    await answer(projectId, 't2', false);
  }, 400_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);


  it('keeps the easy target as a completed case and the hard one «in corso» with its real attempts, then the patch changes neither', async () => {
    // Two days later t2 fails again: two real attempts, still not learned.
    await travel(2);
    await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === 't2' && entry.level === 2 && entry.status === 'admitted'), 'No second L2 item for t2.', 120_000);
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 })).status).toBe('completed');
    await answer(projectId, 't2', false);
    const { velocity } = await reading(projectId);
    expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 1, medianAttempts: 1, medianCalendarDays: 0, demonstrated: 0 });
    expect(velocity.firstMilestone.completed.cases).toMatchObject([{ targetId: 't1', attempts: 1, requiredLevel: 2, revision: '1', origin: 'path' }]);
    expect(velocity.firstMilestone.inProgress).toMatchObject([{ targetId: 't2', attempts: 2, faced: true, requiredLevel: 2, revision: '1' }]);
    expect(velocity.firstMilestone.inProgress[0]!.calendarDaysSoFar).toBeGreaterThanOrEqual(2);
    expect(velocity.weeks.reduce((total, week) => total + week.learnedTargets, 0)).toBe(1);
    expect(velocity).toMatchObject({ domain: 'SQL', perimeter: { directlyComparable: true, roadmapVersions: ['1'] } });
    expect(velocity.timeLabel).toMatch(/calendario/i);
  }, 300_000);

  it('a patch that splits the concept and adds targets keeps the hard case, adds no learned target and declares the counts not directly comparable', async () => {
    const closedBefore = encodeURIComponent('2026-01-08T23:59:59.000Z');
    const before = (await reading(projectId, `?to=${closedBefore}`)).velocity;
    await travel(1);
    nextPatch = { operations: [
      { type: 'split_concept', conceptId: 'joins', concepts: [{ id: 'joins-a', title: 'Join interne', estimatedMinutes: 15, prerequisiteIds: [] }, { id: 'joins-b', title: 'Join esterne', estimatedMinutes: 15, prerequisiteIds: [] }],
        targetAssignments: [{ targetId: 't1', conceptId: 'joins-a' }, { targetId: 't2', conceptId: 'joins-b' }] },
      { type: 'add_concept', concept: { id: 'extra', title: 'Dettagli', estimatedMinutes: 15, prerequisiteIds: [] },
        targets: [{ id: 't3', statement: 'Dettaglio uno', revision: '1', requiredLevel: 2 }, { id: 't4', statement: 'Dettaglio due', revision: '1', requiredLevel: 2 }] },
    ] };
    const current = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: current.roadmap!.version, request: 'Suddividi' });
    const patch = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'The patch was not proposed.');
    await client.confirmRoadmapPatch(projectId, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
    await eventually(() => reading(projectId), (value) => value.velocity.perimeter.roadmapVersions.length === 2, 'The patch is not in the reading.');

    const { velocity } = await reading(projectId);
    // The hard case is still there with its attempts, its concept moved; the added targets are new cases, not learned ones.
    expect(velocity.firstMilestone.inProgress.map(({ targetId, attempts, conceptId }) => ({ targetId, attempts, conceptId }))).toEqual([
      { targetId: 't2', attempts: 2, conceptId: 'joins-b' }, { targetId: 't3', attempts: 0, conceptId: 'extra' }, { targetId: 't4', attempts: 0, conceptId: 'extra' },
    ]);
    expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 1, medianAttempts: 1, medianCalendarDays: 0 });
    // The easy target was learned on the concept it belonged to then, before the split moved it.
    expect(velocity.firstMilestone.completed.cases).toMatchObject([{ targetId: 't1', conceptId: 'joins' }]);
    expect(velocity.weeks.reduce((total, week) => total + week.learnedTargets, 0)).toBe(1);
    expect(velocity.perimeter).toMatchObject({ directlyComparable: false, addedTargetIds: ['t3', 't4'], removedTargetIds: [] });
    expect(velocity.perimeter.note).toMatch(/non dimostrano maggiore velocità/);
    // The closed period before the patch is not rewritten by it.
    expect((await reading(projectId, `?to=${closedBefore}`)).velocity).toEqual(before);
    expect(before.perimeter.directlyComparable).toBe(true);
  }, 300_000);

  it('refuses a period far beyond the project instead of building a row for each of its weeks, and keeps the empty weeks of an ordinary one', async () => {
    const far = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/progress-reading?to=${encodeURIComponent('9999-12-31T00:00:00.000Z')}`);
    expect(far.status).toBe(400);
    expect(await far.json()).toMatchObject({ error: 'unsupported_period' });
    const ordinary = (await reading(projectId, `?to=${encodeURIComponent('2026-03-01T00:00:00.000Z')}`)).velocity;
    // Eight calendar weeks from the project's start to the chosen end: every one has its row, the empty ones too.
    expect(ordinary.weeks.length).toBe(8);
    expect(ordinary.weeks.slice(1).every((week, index) => Date.parse(week.weekStart) - Date.parse(ordinary.weeks[index]!.weekStart) === 7 * 86_400_000)).toBe(true);
    expect(ordinary.weeks.filter((week) => week.learnedTargets === 0).length).toBeGreaterThan(5);
  }, 120_000);
});

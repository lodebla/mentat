// FIXI03 (review of I03, findings 3 and 4): a direct test-out is demonstrated knowledge, not learning along the path; a closed period keeps
// its denominators and context after a patch of the roadmap.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Measure = { id: string; value: number; denominator: { value: number }; breakdown?: Record<string, number>; context: { roadmapVersions: string[] } };
type Reading = { measures: Measure[]; history: { targets: { targetId: string; origin: string }[] }; currentMastery: { targetId: string }[] };

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
let nextPatch: object = {};
// The services read a fixed clock: the learning happens on 10 January, the patch in February after a restart.
let now = new Date('2026-01-10T09:00:00.000Z');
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
const itemFor = (targetId: string, level: number, sequence: number) => level === 1
  ? { itemId: `fixi03-${targetId}-l1-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
      level: 1, type: 'multiple_choice', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }], estimatedDurationSeconds: 45, version: 1, status: 'draft' }
  : { itemId: `fixi03-${targetId}-l2-${sequence}`, knowledgeTarget: targetId, targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
      level: 2, type: 'completion', prompt: `Quale join conserva le righe di sinistra? (${sequence})`,
      ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft' };
let generated = 0;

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

async function reading(query = ''): Promise<Reading> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/progress-reading${query}`);
  expect(response.status).toBe(200);
  return await response.json() as Reading;
}

const measure = (value: Reading, id: string) => value.measures.find((entry) => entry.id === id)!;

/** Answers the open exercise on the target correctly, closes its perceived difficulty and waits for the evaluation. */
async function pass(targetId: string): Promise<void> {
  const snapshot = await eventually(() => client.getProject(projectId), (value) => (value.exercises ?? []).some((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer'), `No open exercise on ${targetId}.`, 120_000);
  const exerciseId = snapshot.exercises!.find((entry) => entry.targetId === targetId && entry.phase === 'awaiting_answer')!.exerciseId;
  await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
  await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'difficulty_pending', `The answer on ${targetId} was not accepted.`);
  await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', `The answer on ${targetId} was not evaluated.`);
  expect(evaluated).toMatchObject({ evidence: { outcome: 'pass' } });
}

describe('FIXI03: the reading of a period names where the knowledge comes from and keeps its own roadmap', () => {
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
          version: '1', concepts: [
            { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] },
            { id: 'sub', title: 'Sottoquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
          ],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'joins', revision: '1', statement: 'Scegliere una join', requiredLevel: 2 },
            { id: 's1', conceptId: 'sub', revision: '1', statement: 'Spiegare una sottoquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'sub'] }],
        };
        else if (name === 'propose_roadmap_patch') output = nextPatch;
        else if (name === 'submit_exercise_draft') {
          const level = preparation.level ?? 2;
          output = { item: { ...itemFor(preparation.targetId ?? 't1', level, ++generated), ...(preparation.difficultyBand ? { difficultyBand: preparation.difficultyBand } : {}) } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixi03@example.test', password: 'a-long-fixi03-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    projectId = (await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    // The available node prepares its L2 items in background: the test-out on t1 and the ordinary exercise on t2 find them ready.
    await eventually(() => client.getProject(projectId), (snapshot) => ['t1', 't2'].every((targetId) => (snapshot.exercisePreparations ?? []).some((entry) => entry.targetId === targetId && entry.level === 2 && entry.status === 'admitted')), 'L2 items were not prepared.', 120_000);

    // A direct test-out on the locked node: prepared on request, then administered by the worker's continuation.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 's1', level: 1, testOut: true })).status).toBe('accepted');
    await pass('s1');
    // A direct test-out on a ready item, administered at once.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1, testOut: true })).status).toBe('completed');
    await pass('t1');
    // Ordinary learning along the path.
    expect((await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 2 })).status).toBe('completed');
    await pass('t2');
    await eventually(() => reading(), (value) => value.history.targets.length === 3, 'The three targets were not learned.');
  }, 400_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('a pass in a direct test-out is demonstrated knowledge, like a test-out run, and the breakdown says so', async () => {
    const value = await reading();
    expect(Object.fromEntries(value.history.targets.map(({ targetId, origin }) => [targetId, origin]))).toEqual({ s1: 'demonstrated', t1: 'demonstrated', t2: 'path' });
    expect(measure(value, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 }, breakdown: { path: 1, demonstrated: 2, total: 3 } });
  });

  it('a closed period keeps its denominators and context after a concept is removed; the current roadmap is read apart', async () => {
    now = new Date('2026-02-05T09:00:00.000Z');
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    const january = `?to=${encodeURIComponent('2026-01-31T23:59:59.999Z')}`;
    const closed = await reading(january);
    expect(measure(closed, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 } });
    expect(measure(closed, 'learned_concepts')).toMatchObject({ value: 2, denominator: { value: 2 } });

    nextPatch = { operations: [{ type: 'remove_concept', conceptId: 'sub' }] };
    const before = await client.getProject(projectId);
    await client.requestRoadmapPatch(projectId, { commandId: newCommandId(), expectedRoadmapVersion: before.roadmap!.version, request: 'Togli le sottoquery' });
    const patch = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmapPatch?.status === 'proposed', 'The patch was not proposed.');
    await client.confirmRoadmapPatch(projectId, { commandId: newCommandId(), workId: patch.roadmapPatch!.workId, expectedRoadmapVersion: patch.roadmap!.version, expectedPatchVersion: patch.roadmapPatch!.version });
    expect((await client.getProject(projectId)).roadmap!.proposal!.concepts.map(({ id }) => id)).toEqual(['joins']);

    // The same closed period reads the same: three of three, never «3 su 2», with the context of the version in force then.
    const reread = await reading(january);
    expect(reread.measures).toEqual(closed.measures);
    // Current mastery is the coverage of the current roadmap.
    expect(reread.currentMastery.map(({ targetId }) => targetId)).toEqual(['t1', 't2']);
    // A period across the patch counts every target in force during it and names both versions.
    const across = await reading();
    expect(measure(across, 'learned_targets')).toMatchObject({ value: 3, denominator: { value: 3 } });
    expect(measure(across, 'learned_targets').context.roadmapVersions).toHaveLength(2);
  }, 120_000);
});

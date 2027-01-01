// E07: a partially answered completion is corrected by code and feeds memory.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The generator answers every draft with the fixed id of `itemToPrepare`: one admission per item, whatever the preparation (explicit
// or a background refill of the pool) that completes first; the others fail as duplicates.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const providerCalls: string[] = [];
const tutorInputs: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();
// Preparation and a comment after grading are not part of the scoring call.
const backgroundPreparation: Record<string, true> = { submit_exercise_draft: true, submit_solver_feedback: true, submit_exercise_decision: true };
const foregroundCalls = (from: number) => providerCalls.slice(from).filter((name) => !backgroundPreparation[name] && name !== 'explain');

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// A two-space completion without options: it measures recall, and a partial answer is a legitimate answer.
const recallItem = {
  itemId: 'e07-completion', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'completion', prompt: 'La ___ conserva le righe di sinistra senza corrispondenza; la ___ le scarta.',
  ordered: true, spaces: [
    { id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' },
    { id: 's2', acceptedAnswers: ['INNER JOIN'], measurement: 'recall' },
  ],
  estimatedDurationSeconds: 60, version: 1, status: 'draft',
};
// Recognition of «t1» at level 1: passed before the tests, so that the next exercise of «t1» is a level 2 completion.
const recognitionItem = {
  itemId: 'e07-recognition', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
let itemToPrepare: typeof recallItem | typeof recognitionItem | typeof matchingDraft | typeof optionsItem = recallItem;
// The level 1 formats are tried on «t2», whose ladder is still at level 1.
const matchingDraft = {
  itemId: 'e07-matching', knowledgeTarget: 't2', targetRevision: '1', memoryMeasurement: 'none',
  difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft',
  level: 1, type: 'matching', prompt: 'Associa ciascuna join al suo risultato.',
  leftItems: [
    { id: 'l1', text: 'LEFT JOIN', correctOptionId: 'r1' },
    { id: 'l2', text: 'INNER JOIN', correctOptionId: 'r2' },
    { id: 'l3', text: 'CROSS JOIN', correctOptionId: 'r3' },
  ],
  rightOptions: [
    { id: 'r1', text: 'Conserva le righe sinistre' },
    { id: 'r2', text: 'Solo corrispondenze' },
    { id: 'r3', text: 'Prodotto cartesiano' },
    { id: 'r4', text: 'Ordina le righe', distractorRationale: 'Una join non implica ordinamento.' },
  ],
};
const optionsItem = {
  ...recallItem, itemId: 'e07-options', knowledgeTarget: 't2', level: 1, memoryMeasurement: 'none',
  spaces: [
    { id: 's1', acceptedAnswers: ['LEFT JOIN'], options: [
      { id: 'o1', text: 'LEFT JOIN' }, { id: 'o2', text: 'CROSS JOIN', distractorRationale: 'Il prodotto cartesiano non conserva soltanto le righe richieste.' }, { id: 'o3', text: 'INNER JOIN' },
    ] },
    { id: 's2', acceptedAnswers: ['INNER JOIN'], options: [
      { id: 'o4', text: 'INNER JOIN' }, { id: 'o5', text: 'LEFT JOIN' }, { id: 'o6', text: 'CROSS JOIN' },
    ] },
  ],
};

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('E07 acceptance: a partially answered completion is corrected by code and feeds memory', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; messages: unknown[]; tools: { function: { name: string } }[] };
        const name = input.tools.some((tool) => tool.function.name === 'explain') ? 'explain' : input.tools[0]!.function.name;
        providerCalls.push(name);
        let output: unknown;
        if (name === 'explain') tutorInputs.push(JSON.stringify(input.messages));
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: '1', statement: 'Riconoscere una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'explain') output = { conceptId: 'joins', intent: 'Feedback', presentation: { message: 'Rivediamo la seconda join.' } };
        else if (name === 'submit_exercise_draft') output = { item: itemToPrepare };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: itemToPrepare };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => new Date('2026-11-17T10:00:00.000Z') } });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e07@example.test', password: 'a-long-e07-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) {
      await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    }

    const project = await client.createProject({ commandId: newCommandId(), topic: 'SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } });
    projectId = project.projectId;
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.roadmap?.status === 'proposed' || snapshot.roadmap?.status === 'failed', 'Roadmap was not proposed.');
    expect(proposed.roadmap?.status).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => (snapshot.exercisePreparations?.length ?? 0) > 0 && snapshot.exercisePreparations!.every((entry) => entry.status !== 'pending'), 'Preparations did not settle.');
    expect((await client.getProject(projectId)).exercisePreparations).toContainEqual(expect.objectContaining({ itemId: recallItem.itemId, status: 'admitted' }));
    // The learner passes a level 1 exercise of «t1»: its next exercise is at level 2.
    itemToPrepare = recognitionItem;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.itemId === recognitionItem.itemId && entry.status === 'admitted') ?? false, 'Recognition was not prepared.');
    const recognition = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: recognition, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: recognition, choice: 'easy' });
    expect(await eventually(() => client.getExercise(projectId, recognition), (view) => view.phase === 'evaluated', 'Recognition was not evaluated.')).toMatchObject({ evidence: { outcome: 'pass' } });
    itemToPrepare = recallItem;
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('refuses an empty or foreign answer, accepts a partial one and measures a recall failure without any reviewer', async () => {
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const before = await client.getExercise(projectId, exerciseId);
    expect(before.phase).toBe('awaiting_answer');
    // The accepted answers are not revealed before the evaluation.
    expect(JSON.stringify(before)).not.toContain('INNER JOIN');

    const completion = (answers: { spaceId: string; value: string }[]) => ({ kind: 'answer', response: { type: 'completion', answers } }) as const;
    // Nothing filled in, an unknown space and a repeated space are all refused before anything is saved.
    await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: completion([]) })).rejects.toThrow();
    await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: completion([{ spaceId: 'unknown', value: 'LEFT JOIN' }]) })).rejects.toThrow();
    await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: completion([{ spaceId: 's1', value: 'LEFT JOIN' }, { spaceId: 's1', value: 'INNER JOIN' }]) })).rejects.toThrow();
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');

    // Only the first space is filled in (with a different case and extra spaces): the answer is accepted.
    const callsBeforeAnswer = providerCalls.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: completion([{ spaceId: 's1', value: '  left join ' }]) });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Completion was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');

    // One space right and one omitted is a partial outcome: memory records a failed recall rated Again,
    // whatever difficulty the learner perceived; it is never "not measured".
    expect(evaluated.evidence).toMatchObject({ outcome: 'partial', recallOutcome: 'failure', fsrsRating: 1 });
    expect(evaluated.evidence).toMatchObject({
      closedScorerVersion: 'closed-scorer-v1', reviewerVersion: null,
      criteria: [{ id: 's1', met: true }, { id: 's2', met: false }],
      detail: { type: 'completion', completions: [
        { spaceId: 's1', answer: '  left join ', normalizedAnswer: 'leftjoin', met: true },
        { spaceId: 's2', answer: null, normalizedAnswer: null, met: false },
      ] },
    });
    expect(evaluated.evidence).not.toHaveProperty('misconceptions');
    // The code corrected it: no model was called between the answer and the outcome.
    expect(foregroundCalls(callsBeforeAnswer)).toEqual([]);
    // After the outcome the learner sees the solution of each space next to what they wrote.
    const visible = JSON.stringify(evaluated);
    expect(visible).toContain('LEFT JOIN');
    expect(visible).toContain('INNER JOIN');
    expect(visible).toContain('  left join ');
    const snapshot = await client.getProject(projectId);
    const memory = snapshot.memory?.find((entry) => typeof entry.memory === 'object' && entry.memory !== null && 'targetId' in entry.memory && entry.memory.targetId === 't1')?.memory;
    expect(memory).toMatchObject({ status: 'scheduled' });
    expect(evaluated.memory).toEqual(memory);
    const completed = (await client.getProjectEventHistory(projectId)).events.filter((event) => event.type === 'exercise_evaluation_completed' && JSON.stringify(event.data).includes(exerciseId));
    expect(completed).toHaveLength(1);
    expect(completed[0]?.data).toEqual(evaluated);
    expect(evaluated.memorySnapshot).toMatchObject({ eventId: completed[0]?.eventId, seq: completed[0]?.seq, memory: evaluated.memory });
    await eventually(() => client.getProject(projectId), (project) => project.conversation?.entries.some((entry) =>
      entry.author === 'tutor' && entry.text.includes('spazio indicato')) ?? false, 'Missing feedback on the omitted space.');
  }, 120_000);

  it('rates a fully correct completion Good even when the learner calls it hard', async () => {
    itemToPrepare = { ...recallItem, itemId: 'e07-completion-second' };
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.filter((entry) => entry.status === 'admitted').length === 3, 'Second completion was not prepared.');
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }, { spaceId: 's2', value: 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'very_hard' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Second completion was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    // Second observation on the same day: it is measured and applied, not dropped.
    expect(evaluated.evidence).toMatchObject({ outcome: 'pass', recallOutcome: 'success', fsrsRating: 3 });
    const completed = (await client.getProjectEventHistory(projectId)).events.filter((event) => event.type === 'exercise_evaluation_completed');
    expect(completed).toHaveLength(3);
    expect(evaluated.memory).toMatchObject({ status: 'scheduled', card: { reps: 2 } });
    expect(evaluated.memorySnapshot).toMatchObject({ memory: evaluated.memory });
  }, 120_000);

  it('validates one-to-one matching before saving and retains shuffled IDs and raw correction', async () => {
    itemToPrepare = matchingDraft;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 1 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.filter((entry) => entry.status === 'admitted').length === 4, 'Matching not prepared.');
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't2' });
    const shown = await client.getExercise(projectId, exerciseId);
    expect(shown.item?.leftItems?.map(({ id }) => id).sort()).toEqual(['l1', 'l2', 'l3']);
    expect(shown.item?.rightOptions?.map(({ id }) => id).sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(JSON.stringify(shown)).not.toContain('correctOptionId');
    expect(JSON.stringify(shown)).not.toContain('distractorRationale');
    const answer = (pairs: { leftId: string; rightId: string }[]) => ({ kind: 'answer', response: { type: 'matching', pairs } }) as const;
    for (const pairs of [[], [{ leftId: 'foreign', rightId: 'r1' }], [{ leftId: 'l1', rightId: 'foreign' }],
      [{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l1', rightId: 'r2' }],
      [{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l2', rightId: 'r1' }]]) {
      await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: answer(pairs) })).rejects.toThrow();
      expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
    }
    const calls = providerCalls.length;
    const tutorCalls = tutorInputs.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: answer([{ leftId: 'l1', rightId: 'r1' }, { leftId: 'l2', rightId: 'r4' }]) });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'cannot_say' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Matching not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Expected evaluation');
    expect(foregroundCalls(calls)).toEqual([]);
    expect(evaluated.item).toEqual(shown.item);
    expect(evaluated.evidence).toMatchObject({ outcome: 'fail', recallOutcome: 'not_measured', fsrsRating: null,
      closedScorerVersion: 'closed-scorer-v1', reviewerVersion: null,
      detail: { type: 'matching', matches: expect.arrayContaining([
        { leftId: 'l1', selectedRightId: 'r1', correctRightId: 'r1' },
        { leftId: 'l2', selectedRightId: 'r4', correctRightId: 'r2' },
        { leftId: 'l3', selectedRightId: null, correctRightId: 'r3' },
      ]) } });
    expect(evaluated.evidence.criteria.map(({ id }) => id)).toEqual(shown.item?.leftItems?.map(({ id }) => id));
    // TAUGHT: the outcome of an exercise of the active study session starts the Tutor's return turn, which reads the correction.
    await eventually(() => client.getProject(projectId), () => tutorInputs.length > tutorCalls, 'Tutor not invoked.');
    expect(tutorInputs.at(-1)).toContain('selectedRightId');
    expect(tutorInputs.at(-1)).toContain('Una join non implica ordinamento.');
  }, 120_000);

  it('keeps completion spaces ordered, validates option IDs and saves a partial recognition answer without Reviewer', async () => {
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.conversation?.status === 'idle', 'Tutor still active.');
    itemToPrepare = optionsItem;
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't2', level: 1 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.filter((entry) => entry.status === 'admitted').length === 5, 'Options not prepared.');
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't2' });
    const shown = await client.getExercise(projectId, exerciseId);
    expect(shown.item?.spaces?.map(({ id }) => id)).toEqual(['s1', 's2']);
    expect(shown.item?.spaces?.map(({ options }) => options?.length)).toEqual([3, 3]);
    expect(JSON.stringify(shown)).not.toContain('acceptedAnswers');
    for (const value of ['LEFT JOIN', 'o4']) {
      await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
        answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value }] } } })).rejects.toThrow();
    }
    const calls = providerCalls.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'o1' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Options not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Expected evaluation');
    expect(foregroundCalls(calls)).toEqual([]);
    expect(evaluated.item).toEqual(shown.item);
    expect(evaluated.evidence).toMatchObject({ outcome: 'partial', recallOutcome: 'not_measured',
      criteria: [{ id: 's1', met: true }, { id: 's2', met: false }],
      detail: { completions: [{ spaceId: 's1', answer: 'LEFT JOIN', normalizedAnswer: 'leftjoin', met: true }, { spaceId: 's2', answer: null, normalizedAnswer: null, met: false }] } });
  }, 120_000);

  it('records a wrong recall completion as failure rather than not measured', async () => {
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    const calls = providerCalls.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LETF JOIN' }, { spaceId: 's2', value: 'CROSS JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Wrong recall not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Expected evaluation');
    expect(evaluated.evidence).toMatchObject({ outcome: 'fail', recallOutcome: 'failure', fsrsRating: 1,
      criteria: [{ id: 's1', met: false }, { id: 's2', met: false }] });
    expect(foregroundCalls(calls)).toEqual([]);
    expect(evaluated.memory).toMatchObject({ status: 'scheduled', card: { reps: 3 } });
  }, 120_000);
});

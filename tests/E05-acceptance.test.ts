// E05: a prepared item is administered, answered once and applied once.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommandReceipt } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const providerCalls: string[] = [];
let endpointCredentialId = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// Recognition and recall are separate: only option-free L2 exercises measure memory.
const poolItem = {
  itemId: 'e05-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
const recallItem = {
  itemId: 'e05-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
let itemToPrepare: typeof poolItem | typeof recallItem = poolItem;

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

describe('E05 acceptance: a prepared item is administered, answered once and applied once', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        const name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
        providerCalls.push(name);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'exercise') output = { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare senza aiuti', presentation: { message: 'Prova a riconoscere la join.' } };
        else if (name === 'submit_exercise_draft') output = { item: { ...itemToPrepare, itemId: itemToPrepare.itemId === 'e05-erasure-recall' ? itemToPrepare.itemId : preparation.itemId } };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e05@example.test', password: 'a-long-e05-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver']] as const) {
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
    await eventually(() => client.getProject(projectId), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Initial background pool did not settle.');
    const recognition = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const prepared = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === recognition.workId)?.status !== 'pending', 'Item was not prepared.');
    expect(prepared.exercisePreparations?.find((entry) => entry.workId === recognition.workId)).toMatchObject({ status: 'admitted' });
    itemToPrepare = recallItem;
    const recall = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const recallPrepared = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === recall.workId)?.status !== 'pending', 'Recall item was not prepared.');
    expect(recallPrepared.exercisePreparations?.find((entry) => entry.workId === recall.workId)).toMatchObject({ status: 'admitted' });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('administers the prepared pool item without revealing the solution and refuses an empty answer', async () => {
    const command = { commandId: newCommandId(), targetId: 't1' };
    let receipt: CommandReceipt | undefined;
    const exerciseId = await administeredExerciseId({
      administerExercise: async (id: string, request: typeof command) => (receipt = await client.administerExercise(id, request)),
      getProject: (id: string) => client.getProject(id),
    }, projectId, command);
    // Same commandId, same administration.
    expect(await client.administerExercise(projectId, command)).toEqual(receipt);

    const view = await client.getExercise(projectId, exerciseId);
    expect(view.phase).toBe('awaiting_answer');
    expect(view).not.toHaveProperty('selfAssessment');
    const visible = JSON.stringify(view);
    expect(visible).toContain(poolItem.prompt);
    // The three options are shown, but nothing tells which one is correct, and no outcome exists yet.
    for (const option of poolItem.options) expect(visible).toContain(option.text);
    expect(visible).not.toMatch(/"correct"\s*:/);
    expect(visible).not.toMatch(/"outcome"\s*:/);
    // Ordinary learner APIs never expose Elo.
    expect(visible.toLowerCase()).not.toContain('elo');
    expect(JSON.stringify(await client.getProject(projectId)).toLowerCase()).not.toContain('elo');

    // An empty selection is rejected and not stored: the exercise is still waiting for its one answer.
    await expect(client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: [] } },
    })).rejects.toThrow();
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  }, 90_000);

  it('applies a valid evaluation exactly once and publishes evidence, progress and memory together', async () => {
    // The learner passes a level 1 recognition first: the next exercise of the target is the level 2 recall.
    const recognitionId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: recognitionId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: recognitionId, choice: 'easy' });
    expect(await eventually(() => client.getExercise(projectId, recognitionId), (view) => view.phase === 'evaluated', 'Recognition was not evaluated.')).toMatchObject({ evidence: { outcome: 'pass' } });
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    expect((await client.getExercise(projectId, exerciseId)).item).toMatchObject({ type: 'completion', level: 2 });
    const callsBefore = providerCalls.length;

    const answer = { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } as const;
    const submitCommandId = newCommandId();
    const submitted = await client.submitExerciseAnswer(projectId, { commandId: submitCommandId, exerciseId, answer });
    expect(submitted.status).toBe('accepted');
    // The answer is immutable: a different answer for the same exercise is a conflict.
    await expect(client.submitExerciseAnswer(projectId, {
      commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'INNER JOIN' }] } },
    })).rejects.toThrow();

    // Nothing is corrected before the learner says how hard it felt.
    const pending = await client.getExercise(projectId, exerciseId);
    expect(pending.phase).toBe('difficulty_pending');
    expect(pending).not.toHaveProperty('confidence');
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });

    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(evaluated).toMatchObject({ phase: 'evaluated', evidence: { outcome: 'pass' } });
    expect(evaluated).not.toHaveProperty('confidence');
    expect(evaluated).toMatchObject({
      evidence: { recallOutcome: 'success', fsrsRating: 3, recallRuleVersion: 'recall-rating-v1', schedulerPolicyVersion: 'fsrs-v1' },
      memory: { targetId: 't1', targetRevision: '1', status: 'scheduled', schedulerPolicyVersion: 'fsrs-v1' },
    });
    // A closed item is corrected by code: no provider was involved after the administration. Since E06 the pool is
    // refilled in background after administrations and evaluations, so only those preparation roles may run meanwhile.
    const backgroundPreparation: Record<string, true> = { submit_exercise_draft: true, submit_solver_feedback: true, submit_exercise_decision: true };
    expect(providerCalls.slice(callsBefore).filter((name) => !backgroundPreparation[name])).toEqual([]);

    // Repeating every command changes nothing: still one evidence for this exercise.
    await client.submitExerciseAnswer(projectId, { commandId: submitCommandId, exerciseId, answer });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const again = await client.getExercise(projectId, exerciseId);
    expect(again).toEqual(evaluated);

    // The project snapshot read right after the outcome already contains the consequences of the same commit:
    // historical progress and a memory state with a due date for the target. No later asynchronous memory update.
    const snapshot = JSON.stringify(await client.getProject(projectId));
    expect(snapshot).toContain('dueAt');
    expect(snapshot).toContain('recallOutcome');
    expect(snapshot.toLowerCase()).not.toContain('elo');
    // The memory and progress of the outcome do not change afterwards (the pool may still be refilled in the background).
    const consequences = async () => { const view = await client.getProject(projectId); return JSON.stringify({ memory: view.memory ?? null, learning: view.learning ?? null }); };
    const settled = await consequences();
    await delay(1500);
    expect(await consequences()).toEqual(settled);

    // The pedagogical fact is in the project history exactly once.
    if (evaluated.phase !== 'evaluated') throw new Error('Exercise is not evaluated.');
    const evidenceId = evaluated.evidence.evidenceId;
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    const evidenceEvents = history.events.filter((event) => JSON.stringify(event).includes(evidenceId));
    expect(evidenceEvents.length).toBeGreaterThanOrEqual(1);
    expect(new Set(evidenceEvents.map(({ type }) => type)).size).toBe(evidenceEvents.length);
    const controller = new AbortController();
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${projectId}/events?after=${submitted.seq}`, { signal: controller.signal });
    expect(response.ok).toBe(true);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let stream = '';
    try {
      while (!stream.includes('event: exercise_evaluation_completed')) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error('SSE ended before the evaluation fact.');
        stream += decoder.decode(chunk.value, { stream: true });
      }
      const frame = stream.split('\n\n').find((entry) => entry.includes('event: exercise_evaluation_completed'))!;
      const event = JSON.parse(frame.split('\n').find((line) => line.startsWith('data: '))!.slice(6)) as { data: unknown };
      expect(event.data).toMatchObject({ evidence: { evidenceId, recallOutcome: 'success', fsrsRating: 3 },
        learning: { concessions: { targetLearned: [{ targetId: 't1' }] } },
        memorySnapshot: { memory: { status: 'scheduled', targetId: 't1' } } });
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
  }, 120_000);

  it('erases session memory derivatives and preserves the remaining observations, then erases the project', async () => {
    itemToPrepare = { ...recallItem, itemId: 'e05-erasure-recall' };
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.itemId === 'e05-erasure-recall' && entry.status === 'admitted') ?? false, 'Erasure item was not prepared.');
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const sessionId = (await client.getProject(projectId)).focus.activeSessionId!;
    // The first test left a trial open outside any chat: the chat starts no other until the learner concludes it.
    const open = (await client.getProject(projectId)).exercises!.filter((entry) => entry.phase === 'awaiting_answer');
    expect(open).toHaveLength(1);
    await expect(client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1' }))
      .rejects.toMatchObject({ status: 409, details: { conflictType: 'exercise_answer_required', factId: open[0]!.exerciseId } });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId: open[0]!.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId: open[0]!.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(projectId, open[0]!.exerciseId), (view) => view.phase === 'evaluated', 'The open trial was not evaluated.');
    const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId: 't1' });
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Erasure evaluation did not finish.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    const evidenceId = evaluated.evidence.evidenceId;
    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const snapshot = await client.getProject(projectId);
    expect(JSON.stringify(snapshot)).not.toContain(evidenceId);
    expect(JSON.stringify(await client.getProjectEventHistory(projectId, undefined, 100))).not.toContain(evidenceId);
    expect(snapshot.memory?.[0]).toMatchObject({ memory: { status: 'scheduled' } });
    await expect(client.getExercise(projectId, exerciseId)).rejects.toMatchObject({ status: 404 });
    expect(await environment.runCli(['erase', '--project', projectId])).toBe('Project erased.');
    await expect(client.getProject(projectId)).rejects.toMatchObject({ status: 404 });
  }, 120_000);

  it('lets the Tutor administer a prepared item in its confirmed turn', async () => {
    itemToPrepare = poolItem;
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local',
      model: 'tutor', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
    await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
    const project = await client.createProject({ commandId: newCommandId(), topic: 'Tutor SQL', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Tutor project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Tutor roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Tutor background pool did not settle.');
    const preparation = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === preparation.workId)?.status === 'admitted', 'Tutor pool missing.');
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    await client.startTutor(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
    const snapshot = await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'failed' || (view.exercises?.length ?? 0) > 0, 'Tutor exercise did not settle.');
    expect(snapshot.exercises).toHaveLength(1);
    expect(snapshot.exercises?.[0]).toMatchObject({ phase: 'awaiting_answer', sessionId: focus.activeSessionId, item: { prompt: poolItem.prompt } });
    expect(snapshot.conversation?.entries.at(-1)).toMatchObject({ action: 'exercise' });
    expect(snapshot.conversation?.status).toBe('idle');
  }, 120_000);
});


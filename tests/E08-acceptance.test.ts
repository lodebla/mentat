// Acceptance tests written by the orchestrator BEFORE the implementation of E08.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Assumption made without seeing the implementation (rename if the contract differs, keep the behaviour):
// the administration of a prepared pool item is a project command reachable as
// `client.administerExercise(projectId, { commandId, targetId, level })`, whose receipt carries `refs.exerciseId`.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
let projectId = '';
const providerCalls: string[] = [];
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

// A multiple-answer item: two correct options and two wrong ones. The learner is not told how many are correct.
// Field names follow the E05 fixture and the name `multiple_response` is an assumption; adapt them to the contract,
// keep the behaviour. Setup (preparation, administration command) must follow whatever E05 finally merged.
const poolItem = {
  itemId: 'e08-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quali join conservano righe senza corrispondenza?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'FULL OUTER JOIN', correct: true }, { id: 'o3', text: 'INNER JOIN', correct: false }, { id: 'o4', text: 'CROSS JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
};
let itemToPrepare = poolItem;
const targetIds = ['pass', 'penalty', 'all-four', 'partial', 'all-three', 'invalid'];

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 40_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

describe('E08 acceptance: multiple answers with a penalty for wrong selections', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        const name = input.tools[0]!.function.name;
        providerCalls.push(name);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: targetIds.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Riconoscere join: ${id}`, requiredLevel: 2 })),
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e08@example.test', password: 'a-long-e08-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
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
    await eventually(() => client.getProject(projectId), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Initial background preparations did not settle.');
    for (const targetId of targetIds) {
      itemToPrepare = { ...poolItem, itemId: `e08-${targetId}`, knowledgeTarget: targetId,
        options: targetId === 'all-three' ? poolItem.options.slice(0, 3) : poolItem.options };
      const preparation = await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 1 });
      const prepared = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === preparation.workId)?.status !== 'pending', 'Item was not prepared.');
      expect(prepared.exercisePreparations?.find((entry) => entry.workId === preparation.workId)).toMatchObject({ status: 'admitted' });
    }
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  // Administers the item, answers with the given option ids and returns the evaluated exercise view.
  async function attempt(targetId: string, selectedOptionIds: string[], expectedMet: number, expectedWrong: string[] = []) {
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId, level: 1 });
    const exerciseId = receipt.refs.exerciseId!;
    const initial = await client.getExercise(projectId, exerciseId);
    expect(initial.item).toMatchObject({ instruction: 'Seleziona tutte le risposte corrette', multiple: true });
    expect(initial.item?.options?.map(({ id }) => id).sort()).toEqual(targetId === 'all-three' ? ['o1', 'o2', 'o3'] : ['o1', 'o2', 'o3', 'o4']);
    const before = JSON.stringify(initial);
    // Before the outcome nothing reveals which options are correct, nor how many.
    expect(before).not.toMatch(/"correct"\s*:/);
    expect(before).not.toMatch(/expected(Count|Selections)/i);
    const command = { commandId: newCommandId(), exerciseId, answer: { kind: 'answer' as const, response: { type: 'multiple_choice', selectedOptionIds } } };
    const submitted = await client.submitExerciseAnswer(projectId, command);
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'cannot_say' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    expect(evaluated).toMatchObject({ evidence: { closedScorerVersion: 'closed-scorer-v1', recallOutcome: 'not_measured',
      detail: { incorrectSelectedOptionIds: expect.arrayContaining(expectedWrong) } },
      solution: { options: expect.arrayContaining([{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o3', text: 'INNER JOIN', correct: false }]) } });
    if (evaluated.phase !== 'evaluated') throw new Error('Expected evaluated exercise');
    expect(evaluated.evidence.criteria).toHaveLength(2);
    expect(evaluated.evidence.criteria.filter(({ met }) => met)).toHaveLength(expectedMet);
    expect(evaluated.evidence.detail?.incorrectSelectedOptionIds).toEqual(expect.arrayContaining(expectedWrong));
    expect(evaluated.evidence.detail?.incorrectSelectedOptionIds).toHaveLength(expectedWrong.length);
    const snapshot = await client.getProject(projectId);
    expect(snapshot.exercises?.find((entry) => entry.exerciseId === exerciseId)).toEqual(evaluated);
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
      expect(event.data).toEqual(evaluated);
    } finally {
      controller.abort();
      await reader.cancel().catch(() => undefined);
    }
    expect(await client.submitExerciseAnswer(projectId, command)).toEqual(submitted);
    expect(await client.getExercise(projectId, exerciseId)).toEqual(evaluated);
    return evaluated;
  }

  it('scores max(0, correct selected - wrong selected) with no exception for selecting everything', async () => {
    const callsBefore = providerCalls.length;
    // Both correct, nothing wrong: 2 of 2.
    expect(await attempt('pass', ['o1', 'o2'], 2)).toMatchObject({ evidence: { outcome: 'pass' } });
    // Both correct plus one wrong: 2 - 1 = 1 of 2.
    expect(await attempt('penalty', ['o1', 'o2', 'o3'], 1, ['o3'])).toMatchObject({ evidence: { outcome: 'partial' } });
    // Everything selected: 2 - 2 = 0.
    expect(await attempt('all-four', ['o1', 'o2', 'o3', 'o4'], 0, ['o3', 'o4'])).toMatchObject({ evidence: { outcome: 'fail' } });
    // A partial selection is a valid answer: one correct, nothing wrong = 1 of 2.
    expect(await attempt('partial', ['o1'], 1)).toMatchObject({ evidence: { outcome: 'partial' } });
    // Everything selected with only one distractor: still 1 of 2, not zero.
    expect(await attempt('all-three', ['o1', 'o2', 'o3'], 1, ['o3'])).toMatchObject({ evidence: { outcome: 'partial' } });
    // Closed formats are corrected by code: no model was called for any evaluation. Since E06 the pool is refilled in
    // background after administrations and evaluations, so only those preparation roles may run meanwhile.
    const backgroundPreparation: Record<string, true> = { submit_exercise_draft: true, submit_solver_feedback: true, submit_exercise_decision: true };
    expect(providerCalls.slice(callsBefore).filter((name) => !backgroundPreparation[name])).toEqual([]);
  }, 180_000);

  it('rejects an empty selection and unknown option ids without storing an answer', async () => {
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 'invalid', level: 1 });
    const exerciseId = receipt.refs.exerciseId!;
    for (const selectedOptionIds of [[], ['o1', 'nope'], ['o1', 'o1']]) {
      await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds } } })).rejects.toThrow();
    }
    expect((await client.getExercise(projectId, exerciseId)).phase).toBe('awaiting_answer');
  }, 90_000);
});

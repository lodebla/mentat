// Acceptance tests written by the orchestrator BEFORE the implementation of E07.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Built on the public administration API delivered by E05 (`administerExercise`, `submitExerciseAnswer`,
// `closeExerciseDifficulty`, `getExercise`). Fixture shapes follow E01/E05; adapt names if they differ, keep the behaviour.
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
const itemToPrepare = recallItem;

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

describe('E07 acceptance: a partially answered completion is corrected by code and feeds memory', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        const name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        providerCalls.push(name);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e07@example.test', password: 'a-long-e07-password', birthYear: 1990 });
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
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const prepared = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.level === 2 && entry.status !== 'pending') ?? false, 'Completion item was not prepared.');
    expect(prepared.exercisePreparations?.find((entry) => entry.level === 2)).toMatchObject({ status: 'admitted' });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  it('refuses an empty or foreign answer, accepts a partial one and measures a recall failure without any reviewer', async () => {
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const exerciseId = receipt.refs.exerciseId!;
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
    // The code corrected it: no model was called between the answer and the outcome.
    expect(providerCalls.slice(callsBeforeAnswer)).toEqual([]);
    // After the outcome the learner sees the solution of each space next to what they wrote.
    const visible = JSON.stringify(evaluated);
    expect(visible).toContain('LEFT JOIN');
    expect(visible).toContain('INNER JOIN');
    expect(visible).toContain('  left join ');
    const snapshot = await client.getProject(projectId);
    expect(snapshot.memory?.find((entry) => entry.memory.targetId === 't1')).toMatchObject({ memory: { status: 'scheduled' } });
  }, 120_000);

  it('rates a fully correct completion Good even when the learner calls it hard', async () => {
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const exerciseId = receipt.refs.exerciseId!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId,
      answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }, { spaceId: 's2', value: 'INNER JOIN' }] } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'hard' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Second completion was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    // Second observation on the same day: it is measured and applied, not dropped.
    expect(evaluated.evidence).toMatchObject({ outcome: 'pass', recallOutcome: 'success', fsrsRating: 3 });
  }, 120_000);
});

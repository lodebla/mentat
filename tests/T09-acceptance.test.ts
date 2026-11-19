// Acceptance tests written by the orchestrator BEFORE the implementation of T09.
// Public API only (commands, exercise view, project snapshot, event history) with a controlled provider.
// The implementer may change them, but every change is compared against the saved original and must be justified.
//
// Built on E05 (Tutor `exercise` action administering a pool item), E06 (pool), E10 (failure) and T07 (queue). Assumptions
// to adapt (and log): queued learner messages expose the text «arriverà dopo l'esercizio» while the exercise is open,
// and the Tutor turn after the outcome receives the outcome and the queued text in its request.
// The behaviour asserted below must not change.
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
// The Tutor's scripted answers and what it was sent.
const tutorScript: object[] = [];
const tutorRequests: string[] = [];
// While set, Tutor invocations are held at the provider so a message can be queued behind the open turn.
let tutorGate: PromiseWithResolvers<void> | undefined;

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

describe('T09 acceptance: the Tutor introduces a pool exercise, stays silent during it and comments the outcome as a fact', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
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
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Commento del Tutor.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: { ...itemToPrepare, itemId: itemToPrepare.itemId === 'e05-erasure-recall' ? itemToPrepare.itemId : preparation.itemId } };
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        if (input.model === 'tutor' && tutorGate) await tutorGate.promise;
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't09@example.test', password: 'a-long-t09-password', birthYear: 1990 });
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

  async function tutorStudy(topic: string): Promise<{ id: string; sessionId: string; activationVersion: number }> {
    itemToPrepare = poolItem;
    await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'tutor', endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    const disclosure = (await client.getProviderDisclosures()).find((entry) => entry.role === 'tutor')!;
    await client.acknowledgeProviderDisclosure({ role: 'tutor', disclosureId: disclosure.disclosureId });
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Tutor project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Tutor roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
    const preparation = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations?.find((entry) => entry.workId === preparation.workId)?.status === 'admitted', 'Pool item missing.');
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion };
  }

  it('administers the pool item, holds queued messages until the outcome and then comments it once', async () => {
    const { id, sessionId, activationVersion } = await tutorStudy('Prova dal Tutor');
    // The Tutor writes its own question text: the learner must see the pool item instead.
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare senza aiuti', presentation: { message: 'Introduco una prova. Quale join usi per i duplicati?' } } });
    // While the exercise is open the composer is replaced by the panel and the server refuses help (E05, T07): the learner's
    // message is queued while the Tutor is still introducing the exercise, and must then stay behind it until the outcome.
    const tutorBefore = tutorRequests.length;
    tutorGate = Promise.withResolvers<void>();
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await expect.poll(() => tutorRequests.length - tutorBefore, { timeout: 30_000 }).toBe(1);
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Una domanda per dopo la prova' });
    tutorGate.resolve();
    tutorGate = undefined;
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'Tutor exercise missing.');
    const exercise = administered.exercises![0]!;
    // The learner sees the pool item, not the question the Tutor invented in its message.
    expect(exercise.item?.prompt).toBe(poolItem.prompt);
    expect(JSON.stringify(exercise)).not.toContain('per i duplicati');

    // The queued message starts no Tutor turn during the exercise: it waits for the outcome.
    const waiting = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Una domanda per dopo la prova'), 'Queued message missing.');
    expect(JSON.stringify(waiting.conversation)).toContain('arriverà dopo l’esercizio');
    await delay(2_000);
    expect(tutorRequests.length - tutorBefore).toBe(1);

    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: exercise.exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exercise.exerciseId), (view) => view.phase === 'evaluated', 'Outcome missing.');
    await expect.poll(() => tutorRequests.length - tutorBefore, { timeout: 30_000 }).toBe(2);
    await delay(2_000);
    // Exactly one Tutor turn after the outcome: it receives the outcome as a fact and the queued message together.
    expect(tutorRequests.length - tutorBefore).toBe(2);
    const comment = tutorRequests.at(-1)!;
    expect(comment).toContain('Una domanda per dopo la prova');
    expect(comment).toMatch(/fail|Errata|errat/i);
    const final = await client.getProject(id);
    expect(final.exercises).toHaveLength(1);
  }, 180_000);

  it('sends an exercise on an unknown target or an out-of-range level back to the Tutor without administering anything', async () => {
    const { id, sessionId, activationVersion } = await tutorStudy('Prova non valida');
    const tutorBefore = tutorRequests.length;
    tutorScript.push(
      { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't-unknown', level: 1, intent: 'Verificare', presentation: { message: 'Prova inventata.' } } },
      { name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 4, intent: 'Verificare', presentation: { message: 'Livello inventato.' } } },
      { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Allora spieghiamo le join.' } } },
    );
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const settled = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Allora spieghiamo le join.') || view.conversation?.status === 'failed', 'Tutor did not settle.');
    expect(tutorRequests.length - tutorBefore).toBe(3);
    expect(settled.exercises ?? []).toHaveLength(0);
    expect(JSON.stringify(settled.conversation)).not.toMatch(/Prova inventata|Livello inventato/);
  }, 180_000);
});

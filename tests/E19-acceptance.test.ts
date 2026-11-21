// Acceptance tests written by the orchestrator BEFORE the implementation of E19.
// The implementer may change it, but every change is compared against the saved original and must be justified
// under «Modifiche ai test di acceptance» in decisions/E19.md. The behaviour asserted below must not change;
// fixtures, names and output shapes may be adapted (the orchestrator could not run this file).
// Harness copied from tests/E16-acceptance.test.ts (Tutor driven by a script of tool calls).
// Unknown at writing time, to be adapted: where the stored selection decision is publicly readable (here: any object
// carrying `ruleApplied` inside a public event whose refs name the exercise, shaped like the engine's
// `ExerciseSelectionDecision`) and how the Tutor `exercise` tool carries the request (here `learnerRequest: { kind, quote }`).
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Decision = { policyVersion: string; targetId: string; level: number; ruleApplied: string; learnerRequest: { status: string; reason?: string }; recentEvidenceIds: string[] };

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const poolItem = {
  itemId: 'e15-item', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 1, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
  options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'draft',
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

// A project with two independent nodes, a ready pool item on «joins», an active session on «joins» and one administered exercise.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } });
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

/** Every event of the public history: one page holds at most 100 (the original called `getProjectEventHistory(id, undefined, 500)`). */
async function allEvents(id: string) {
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) return events;
    before = page.nextBefore;
  }
}

describe('E19 acceptance: the next exercise follows confirmed facts and verified learner requests, with the decision stored before the answer', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; draft?: object } : {};
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1',
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 },
            { id: 't2', conceptId: 'subquery', revision: '1', statement: 'Spiegare una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (input.model === 'tutor') {
          const next = tutorScript.shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e19@example.test', password: 'a-long-e19-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    await returnTurnDone(id);
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  /** The Tutor's turn on the outcome takes the next scripted action: the script and the next message wait until it is over. */
  async function returnTurnDone(id: string) {
    await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The turn on the outcome did not finish.');
  }

  function findDecision(value: unknown): Decision | undefined {
    if (!value || typeof value !== 'object') return undefined;
    if ('ruleApplied' in value) return value as Decision;
    for (const child of Object.values(value)) {
      const found = findDecision(child);
      if (found) return found;
    }
    return undefined;
  }
  async function decisionOf(id: string, exerciseId: string): Promise<Decision> {
    const decisions = (await allEvents(id)).filter((event) => event.refs.exerciseId === exerciseId).map((event) => findDecision(event.data)).filter((entry) => entry !== undefined);
    expect(decisions.length).toBeGreaterThan(0);
    return decisions[0]!;
  }
  /** Sends a learner message, lets the scripted Tutor propose an exercise, and returns the new exercise. */
  async function nextExercise(id: string, sessionId: string, text: string, learnerRequest?: { kind: string; quote: string }) {
    const known = new Set(((await client.getProject(id)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Un’altra prova.' }, ...(learnerRequest ? { learnerRequest } : {}) } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
    const shown = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId)), 'The Tutor did not administer a new exercise.');
    return shown.exercises!.find((entry) => !known.has(entry.exerciseId))!.exerciseId;
  }
  async function answerEasily(id: string, exerciseId: string) {
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    await returnTurnDone(id);
  }

  it('stores the decision with policy version, signals and rule before the answer, and never rebuilds it from the outcome', async () => {
    const { id, exerciseId } = await administered('Decisione salvata');
    const before = await decisionOf(id, exerciseId);
    expect(before).toMatchObject({ targetId: 't1', level: 1, learnerRequest: { status: 'none' } });
    expect(before.policyVersion).toBeTruthy();
    expect(before.ruleApplied).toBeTruthy();
    await answerEasily(id, exerciseId);
    expect(await decisionOf(id, exerciseId)).toEqual(before);
  }, 400_000);

  it('ignores a request not quoted from the learner since the last exercise and applies a verified one, never repeating the item just used', async () => {
    const { id, sessionId, exerciseId: first, itemId: firstItem } = await evaluatedPass('Richieste del learner');

    const unquoted = await nextExercise(id, sessionId, 'Va bene, continuiamo.', { kind: 'less_load', quote: 'una frase mai scritta' });
    const ignored = await decisionOf(id, unquoted);
    expect(ignored.learnerRequest).toMatchObject({ status: 'ignored', reason: 'quote_not_found' });
    expect(ignored.ruleApplied).not.toBe('learner_less_load');
    // The easy pass just evaluated is among the signals of the next choice.
    expect(ignored.recentEvidenceIds.length).toBeGreaterThan(0);
    expect((await client.getExercise(id, unquoted)).item?.itemId).not.toBe(firstItem);
    expect(unquoted).not.toBe(first);
    await answerEasily(id, unquoted);

    const quoted = await nextExercise(id, sessionId, 'Preferisco qualcosa di più leggero adesso.', { kind: 'less_load', quote: 'qualcosa di più leggero' });
    expect(await decisionOf(id, quoted)).toMatchObject({ learnerRequest: { status: 'verified' }, ruleApplied: 'learner_less_load' });
  }, 400_000);
});


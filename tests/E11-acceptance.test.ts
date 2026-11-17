// Acceptance tests written by the orchestrator BEFORE the implementation of E11.
// The implementer may change it, but every change is compared against the saved original and must be justified.
// Built on the public exercise API delivered by E05/E09 (administer, submit, difficulty, getExercise, retryExerciseEvaluation).
// Assumptions to adapt (and log): «Non lo so» is `answer: { kind: 'dont_know' }` on submitExerciseAnswer, and «La domanda
// non è chiara» is `client.askExerciseClarification(projectId, { commandId, exerciseId, question, draft })`.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import type { ReviewerVerdict } from '../packages/engine/src/index';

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

// An open L2 question with two criteria: only the Reviewer can say whether they are met.
const openItem = {
  itemId: 'e09-open', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate',
  level: 2, type: 'open_short', prompt: 'Perché una LEFT JOIN può restituire valori NULL nelle colonne di destra?',
  artifacts: [{ type: 'text', goal: 'Materiale testuale: clienti {id: 1}; tabella ordini vuota.' }],
  referenceAnswer: 'Perché conserva le righe di sinistra anche senza corrispondenza e riempie con NULL le colonne di destra.',
  evaluation: { criteria: [{ id: 'c1', text: 'Dice che le righe di sinistra sono conservate', measurement: 'recall' }, { id: 'c2', text: 'Collega i NULL alla mancata corrispondenza', measurement: 'recall' }] },
  estimatedDurationSeconds: 90, version: 1, status: 'draft',
};
let itemToPrepare = openItem;
// What the Reviewer answers next, and what it was sent.
let verdict: ReviewerVerdict = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
const reviewerInputs: string[] = [];
// What the isolated Tutor round of each clarification was sent.
const clarificationInputs: string[] = [];
type ReviewerStep = 'invalid_quote' | 'server_error' | 'unauthorized' | 'wrong_tool' | 'two_tools';
let reviewerSteps: ReviewerStep[] = [];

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

describe('E11 acceptance: «Non lo so» and clarifications are explicit and keep the same administration', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[] };
        let name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        providerCalls.push(name);
        if (name === 'submit_verdict') reviewerInputs.push(body);
        if (name === 'explain') clarificationInputs.push(body);
        const step = name === 'submit_verdict' ? reviewerSteps.shift() : undefined;
        if (step === 'server_error' || step === 'unauthorized') {
          response.writeHead(step === 'server_error' ? 500 : 401, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ error: { message: step } }));
          return;
        }
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 }],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
        };
        else if (name === 'submit_verdict') output = step === 'invalid_quote'
          ? { ...verdict, criteria: [{ id: 'c1', met: true, quote: 'fabricated words absent from answer' }, { id: 'c2', met: false, quote: null }] }
          : verdict;
        else if (name === 'submit_exercise_draft') output = { item: itemToPrepare };
        else if (name === 'submit_solver_feedback') output = { answer: openItem.referenceAnswer, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (name === 'explain') output = { conceptId: 'joins', intent: 'Chiarire il testo', presentation: { message: `Chiarimento numero ${clarificationInputs.length}: le colonne di destra sono quelle della tabella ordini.` } };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: itemToPrepare };
        if (step === 'wrong_tool') name = 'not_submit_verdict';
        const calls = [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }];
        if (step === 'two_tools') calls.push({ ...calls[0]!, index: 1, id: 'call-2' });
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: calls }, finish_reason: null }] })}\n\n`);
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e11@example.test', password: 'a-long-e11-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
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
    const prepared = await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.level === 2 && entry.status !== 'pending') ?? false, 'Open item was not prepared.');
    expect(prepared.exercisePreparations?.find((entry) => entry.level === 2)).toMatchObject({ status: 'admitted' });
  }, 180_000);

  afterAll(async () => {
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  async function submitOpen(text: string, itemId: string) {
    if (itemId !== openItem.itemId) {
      // The pool does not hand out the same item twice in a row: prepare a fresh one for each further attempt.
      itemToPrepare = { ...openItem, itemId };
      await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
      await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.itemId === itemId && entry.status === 'admitted') ?? false, 'Further open item was not prepared.');
    }
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    const exerciseId = receipt.refs.exerciseId!;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    return exerciseId;
  }

  async function answerOpen(text: string, itemId: string) {
    const exerciseId = await submitOpen(text, itemId);
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Open answer was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    return evaluated;
  }

  async function administerFresh(itemId: string) {
    itemToPrepare = { ...openItem, itemId };
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.itemId === itemId && entry.status === 'admitted') ?? false, 'Item was not prepared.');
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    return receipt.refs.exerciseId!;
  }

  it('«Non lo so» fails in code without the reviewer, skips the difficulty question and is never called wrong', async () => {
    const exerciseId = await administerFresh('e11-dont-know');
    // An empty answer is refused, never read as «Non lo so»: the administration keeps waiting.
    await expect(client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: '  ' } } })).rejects.toThrow();
    expect(await client.getExercise(projectId, exerciseId)).toMatchObject({ phase: 'awaiting_answer' });
    const sentBefore = reviewerInputs.length;
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'dont_know' } });
    // No difficulty phase: the evaluation completes without closeExerciseDifficulty.
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', '«Non lo so» was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    expect(evaluated.difficulty).toMatchObject({ status: 'skipped', reason: 'dont_know' });
    expect(reviewerInputs.slice(sentBefore)).toEqual([]);
    // A recall item measures a failed recall rated Again.
    expect(evaluated.evidence).toMatchObject({ outcome: 'fail', recallOutcome: 'failure', fsrsRating: 1, afterClarification: false });
    // «Non lo so» is not a real attempt of first exploration.
    expect(evaluated.learning).toMatchObject({ projections: { targets: [{ targetId: 't1', firstAttemptAt: null }] } });
    const visible = JSON.stringify(evaluated);
    expect(visible).toContain('Non lo so');
    expect(visible).not.toContain('Errata');
  }, 120_000);

  it('a clarification keeps the same administration waiting with the draft intact, and the later answer counts as practice', async () => {
    const exerciseId = await administerFresh('e11-clarify');
    const draft = 'Le righe di sinistra...';
    const questions = ['Cosa intendi per colonne di destra?', 'E se la tabella di destra è vuota?'];
    for (const [index, question] of questions.entries()) {
      await expect(client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId, question: '   ', draft })).rejects.toThrow();
      await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId, question, draft });
      const view = await eventually(
        () => client.getExercise(projectId, exerciseId),
        (current) => current.clarifications?.[index]?.status === 'explained',
        'Clarification was not explained.',
      );
      // Still the same administration, still waiting for the answer, the draft untouched.
      expect(view.phase).toBe('awaiting_answer');
      if (view.phase !== 'awaiting_answer') throw new Error('Missing awaiting exercise');
      expect(view).toMatchObject({ exerciseId, draft });
      expect(view.subphase).toBeUndefined();
      expect(view.clarifications).toHaveLength(index + 1);
      expect(view.clarifications?.[index]).toMatchObject({ round: index + 1, question, explanation: expect.stringContaining(`Chiarimento numero ${index + 1}`) });
      expect(view.clarifications?.[index]?.explainedAt).toBeDefined();
    }
    // The Tutor saw the item and the question, never the reference answer nor the criteria.
    expect(clarificationInputs).toHaveLength(2);
    for (const input of clarificationInputs) {
      expect(input).toContain('colonne di destra');
      expect(input).not.toContain(openItem.referenceAnswer);
      expect(input).not.toContain('Collega i NULL');
    }
    // The item stays in the pool: no retirement, no replacement preparation.
    const project = await client.getProject(projectId);
    expect(project.exercisePreparations?.find((entry) => entry.itemId === 'e11-clarify')).toMatchObject({ status: 'admitted' });
    verdict = { criteria: [{ id: 'c1', met: true, quote: 'righe di sinistra restano' }, { id: 'c2', met: true, quote: 'NULL senza corrispondenza' }], misconceptions: [], flags: [] };
    await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'open_short', text: 'Le righe di sinistra restano, NULL senza corrispondenza.' } } });
    await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Answer after clarification was not evaluated.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    expect(evaluated.evidence).toMatchObject({ outcome: 'pass', afterClarification: true });
    expect(JSON.stringify(evaluated)).toContain('vale come pratica, non come prova');
    // A real answer counts for first exploration, but the evidence measures neither memory nor current mastery.
    expect(evaluated.learning).toMatchObject({ projections: { targets: [{ targetId: 't1', firstAttemptAt: expect.any(String) }] } });
    expect(JSON.stringify(evaluated.memory)).not.toContain(evaluated.evidence.evidenceId);
  }, 180_000);
});

// Acceptance tests written by the orchestrator BEFORE the implementation of E10.
// The implementer may change it, but every change is compared against the saved original and must be justified.
// Built on the public exercise API delivered by E05/E09 (administer, submit, difficulty, getExercise, retryExerciseEvaluation).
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

describe('E10 acceptance: a failed evaluation leaves no grade and the same answer can be retried', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools.some((tool) => tool.function.name === 'exercise') ? 'exercise' : input.tools[0]!.function.name;
        // A generator receives the id its item must carry (preparations of one project must not share one) and the draft to decide on.
        const requested = (): { itemId?: string; draft?: object } => {
          const content = input.messages.findLast((message) => message.role === 'user')?.content ?? '';
          return JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join(''));
        };
        providerCalls.push(name);
        if (name === 'submit_verdict') reviewerInputs.push(body);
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
        else if (name === 'submit_exercise_draft') output = { item: itemToPrepare === openItem && requested().itemId ? { ...openItem, itemId: requested().itemId } : itemToPrepare };
        else if (name === 'submit_solver_feedback') output = { answer: openItem.referenceAnswer, assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: itemToPrepare === openItem && requested().draft ? requested().draft : itemToPrepare };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e10@example.test', password: 'a-long-e10-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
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
    // On a red, the message carries every preparation with its failure and the logs of the processes under test.
    expect(prepared.exercisePreparations?.find((entry) => entry.level === 2), `preparations: ${JSON.stringify(prepared.exercisePreparations)}\n${environment.logs}`).toMatchObject({ status: 'admitted' });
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

  it('a failed evaluation changes nothing the learner owns and offers a retry that is not their fault', async () => {
    const before = await client.getProject(projectId);
    reviewerSteps = ['server_error', 'server_error'];
    const answer = 'Le righe di sinistra restano e i NULL riempiono la destra.';
    const exerciseId = await submitOpen(answer, 'e10-failure');
    const failed = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'Missing technical failure.');
    // No grade, and nothing derived from one: memory, mastery, progress and attempts are exactly as before.
    expect(failed).not.toHaveProperty('evidence');
    const after = await client.getProject(projectId);
    // The snapshot carries memory under `memory` and progress/mastery under `learning` (absent until a first
    // evidence) and `focus.availability`.
    expect(before.memory).toBeDefined();
    expect(JSON.stringify(after.memory)).toBe(JSON.stringify(before.memory));
    expect(JSON.stringify(after.learning ?? null)).toBe(JSON.stringify(before.learning ?? null));
    expect(JSON.stringify(after.focus.availability)).toBe(JSON.stringify(before.focus.availability));
    // The learner is told it is not their fault and how to retry.
    const visible = JSON.stringify(failed);
    expect(visible).toContain('non è un tuo errore');
    expect(visible).toContain('Riprova valutazione');
    expect(visible).not.toMatch(/Errata/);
  }, 120_000);

  it('runs one retry cycle at a time on the original answer, without reopening difficulty, and never re-grades an evaluated answer', async () => {
    reviewerSteps = ['server_error', 'server_error'];
    const answer = 'Conserva le righe di sinistra.';
    const exerciseId = await submitOpen(answer, 'e10-retry');
    await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'error', 'Missing technical failure.');
    const sentBefore = reviewerInputs.length;
    verdict = { criteria: [{ id: 'c1', met: true, quote: 'Conserva le righe di sinistra' }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };

    // Two different retry commands while a cycle may be running: they join the same cycle.
    const first = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    const second = await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    expect(second.refs).toEqual(first.refs);
    const evaluated = await eventually(() => client.getExercise(projectId, exerciseId), (view) => view.phase === 'evaluated', 'Retry did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('Missing evaluated exercise');
    expect(reviewerInputs.slice(sentBefore)).toHaveLength(1);
    // The original answer was judged, and the difficulty chosen before the failure is kept, not asked again.
    expect(reviewerInputs[sentBefore]).toContain(answer);
    expect(evaluated).toMatchObject({ answer: { response: { text: answer } }, evidence: { outcome: 'partial' } });
    expect(JSON.stringify(evaluated)).toContain('easy');

    // A retry after the answer was evaluated calls nobody and adds no evidence.
    await client.retryExerciseEvaluation(projectId, { commandId: newCommandId(), exerciseId });
    await delay(2_000);
    expect(reviewerInputs.slice(sentBefore)).toHaveLength(1);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && event.data.exerciseId === exerciseId)).toHaveLength(1);
  }, 120_000);
});

// Acceptance tests written by the orchestrator BEFORE the implementation of T11.
// The implementer may change it, but every change is compared against the saved original and must be justified.
// Built on E11 (`askExerciseClarification`, `exercise_clarifications`, isolated Tutor round with `explain`).
// The behaviour asserted below must not change; fixtures and names may be adapted (log every change).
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
const verdict: ReviewerVerdict = { criteria: [{ id: 'c1', met: false, quote: null }, { id: 'c2', met: false, quote: null }], misconceptions: [], flags: [] };
const reviewerInputs: string[] = [];
// What the isolated Tutor round of each clarification was sent.
const clarificationInputs: string[] = [];
// Tools the Tutor tries first in the next clarification calls (then it answers with `explain`).
const clarificationTries: string[] = [];
type ReviewerStep = 'invalid_quote' | 'server_error' | 'unauthorized' | 'wrong_tool' | 'two_tools';
const reviewerSteps: ReviewerStep[] = [];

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

describe('T11 acceptance: an isolated clarification round per press, repeatable and blind to reserved data', () => {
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
        if (name === 'explain' && clarificationTries.length) {
          name = clarificationTries.shift()!;
          output = name === 'ask'
            ? { conceptId: 'joins', intent: 'Domandare', presentation: { message: 'Domanda vietata durante il chiarimento.' }, response: { kind: 'free_text' } }
            : { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Esercizio vietato durante il chiarimento.' } };
        }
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 't11@example.test', password: 'a-long-e11-password', birthYear: 1990 });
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

  async function administerFresh(itemId: string) {
    itemToPrepare = { ...openItem, itemId };
    await client.prepareExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    await eventually(() => client.getProject(projectId), (snapshot) => snapshot.exercisePreparations?.some((entry) => entry.itemId === itemId && entry.status === 'admitted') ?? false, 'Item was not prepared.');
    const receipt = await client.administerExercise(projectId, { commandId: newCommandId(), targetId: 't1', level: 2 });
    return receipt.refs.exerciseId!;
  }

  it('each press is one isolated explain round: forbidden actions are refused with a reason, and four rounds in a row are not capped', async () => {
    const exerciseId = await administerFresh('t11-rounds');
    const draft = 'Una bozza che non deve cambiare';
    clarificationTries.push('ask', 'exercise');
    const questions = ['Che cosa sono le colonne di destra?', 'Cosa significa senza corrispondenza?', 'Quale tabella è a sinistra?', 'Che cosa vuol dire conservare?'];
    for (const [index, question] of questions.entries()) {
      const before = clarificationInputs.length;
      await client.askExerciseClarification(projectId, { commandId: newCommandId(), exerciseId, question, draft });
      const view = await eventually(() => client.getExercise(projectId, exerciseId), (current) => current.clarifications?.[index]?.status === 'explained', `Round ${index + 1} was not explained.`);
      expect(view).toMatchObject({ exerciseId, phase: 'awaiting_answer', draft });
      // Every call of the round carries the item text and this question, never the reference answer or the criteria.
      for (const input of clarificationInputs.slice(before)) {
        expect(input).toContain(question);
        expect(input).not.toContain(openItem.referenceAnswer);
        expect(input).not.toContain('Collega i NULL');
      }
      if (index === 0) {
        // `ask` then `exercise` were refused with a reason sent back to the Tutor, then the explain was accepted.
        expect(clarificationInputs.length - before).toBe(3);
        expect(clarificationInputs.at(-2)).toMatch(/ask/);
        expect(clarificationInputs.at(-1)).toMatch(/exercise/);
      }
    }
    const final = await client.getExercise(projectId, exerciseId);
    expect(final.clarifications).toHaveLength(4);
    expect(JSON.stringify(final)).not.toMatch(/Domanda vietata|Esercizio vietato/);
    // Still the same single administration, no evidence produced by the rounds.
    const project = await client.getProject(projectId);
    expect(project.exercises?.filter((exercise) => exercise.exerciseId === exerciseId)).toHaveLength(1);
    const history = await client.getProjectEventHistory(projectId, undefined, 100);
    expect(history.events.filter((event) => event.type === 'exercise_evaluation_completed' && JSON.stringify(event).includes(exerciseId))).toHaveLength(0);
  }, 240_000);
});

// FIXI06 (review of I06, `reviews/I06-review.md`). P1: the selection record of an exercise view has the fields the protocol-1 client knows, no more;
// the tester surface reads its extra signals from the stored decision. P2: a decision stored by the first policy version is read with its candidate
// and its band fallback. P7: a quote that was not verified is not published.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type Explanation = {
  policyVersion: string; ruleApplied: string; candidateItemId?: string;
  learnerRequest: { status: string; quote?: string; reason?: string };
  steps: { rule: string; applied: boolean; text: string }[];
};

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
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

describe('FIXI06: the selection record keeps protocol 1, the tester reads old decisions and no word of an unverified quote', () => {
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
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'fixi06@example.test', password: 'a-long-fixi06-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'fixi06@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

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
  }

  const explanationUrl = (id: string, exerciseId: string) => `${environment.baseUrl}/api/projects/${id}/tester/selections/${exerciseId}`;
  async function explanationOf(id: string, exerciseId: string): Promise<Explanation> {
    const response = await authenticatedFetch(explanationUrl(id, exerciseId));
    expect(response.status).toBe(200);
    return await response.json() as Explanation;
  }

  /** The fields of `selection` in the protocol-1 contract (`ExerciseSelectionRecordSchema` of the first parent of the I06 merge): no other is allowed. */
  const PROTOCOL_1_SELECTION_FIELDS = ['policyVersion', 'targetId', 'targetRevision', 'level', 'recentEvidenceIds', 'learnerRequest', 'requestedBand', 'availability', 'ruleApplied', 'notes', 'candidateItemId', 'candidatePoolItemVersion', 'selectedBand'];

  it('P1: the selection of an administered exercise carries only protocol-1 fields, in the view, in the snapshot and in the event, and the tester still reads the signals', async () => {
    const { id, exerciseId } = await administered('Protocollo 1');
    const outsideProtocol = (selection: object | undefined) => Object.keys(selection ?? {}).filter((field) => !PROTOCOL_1_SELECTION_FIELDS.includes(field));
    const view = await client.getExercise(id, exerciseId);
    expect(view.selection).toBeDefined();
    expect(outsideProtocol(view.selection)).toEqual([]);
    expect(outsideProtocol((await client.getProject(id)).exercises!.find((entry) => entry.exerciseId === exerciseId)!.selection)).toEqual([]);
    const history = await client.getProjectEventHistory(id, undefined, 100);
    const administered_ = history.events.filter((event) => event.type === 'exercise_administered');
    expect(administered_.length).toBeGreaterThan(0);
    for (const event of administered_) expect(outsideProtocol((event.data as { selection?: object }).selection)).toEqual([]);
    // The tester surface reads the recall and the ceiling from the stored decision.
    const explained = await explanationOf(id, exerciseId);
    expect(explained.steps.map((step) => step.rule)).toEqual(expect.arrayContaining(['recall_due', 'hard_ceiling']));
  }, 400_000);

  it('P2: a decision stored by the first policy version is explained with its candidate and its band fallback, in the list and in the detail', async () => {
    const { id, exerciseId } = await administered('Decisione v1');
    const stored = {
      status: 'selected', policyVersion: 'productive-difficulty-v1', targetId: 't1', targetRevision: '1', level: 1, recentEvidenceIds: [],
      learnerRequest: { status: 'none' }, observedEloRating: 1500, requestedBand: 'hard', ruleApplied: 'initial_intermediate', notes: ['difficulty_band_unavailable'],
      candidate: { itemId: 'e15-item', difficultyBand: 'intermediate' }, candidatePoolItemVersion: '1', selectedBand: 'intermediate', preparation: null,
    };
    await database.pool.query('UPDATE exercise_administrations SET selection_decision = $2::jsonb WHERE id = $1', [exerciseId, JSON.stringify(stored)]);
    const detail = await explanationOf(id, exerciseId);
    const listed = (await client.getTesterSelections(id)).selections.find((entry) => entry.exerciseId === exerciseId)!;
    for (const explained of [detail, listed]) {
      expect(explained).toMatchObject({ candidateItemId: 'e15-item', availability: 'band_unavailable', policyVersion: 'productive-difficulty-v1' });
      expect(explained.steps.map((step) => step.rule)).toEqual(expect.arrayContaining(['candidate_choice', 'band_availability']));
    }
  }, 400_000);

  it('P7: a request whose quote was not verified is published without the quote, in the detail and in the list', async () => {
    const { id, sessionId, exerciseId } = await administered('Citazione non verificata');
    await answerEasily(id, exerciseId);
    const ignored = await nextExercise(id, sessionId, 'Va bene.', { kind: 'less_load', quote: 'mai detta' });
    const detail = await explanationOf(id, ignored);
    expect(detail.learnerRequest).toEqual({ status: 'ignored', kind: 'less_load', reason: 'quote_not_found' });
    expect(JSON.stringify(detail)).not.toContain('mai detta');
    const listed = (await client.getTesterSelections(id)).selections.find((entry) => entry.exerciseId === ignored)!;
    expect(JSON.stringify(listed)).not.toContain('mai detta');
  }, 400_000);
});

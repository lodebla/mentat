// I06: the tester reads why a challenge was raised, kept or lowered, as stored before the outcome
// (`GET /api/projects/:id/tester/selections/:exerciseId` and the list): the rules in the order they were evaluated, each with `rule`, `applied`
// and a sentence `text` in Italian; the selection record of an exercise keeps the protocol-1 fields; decisions and facts stored by earlier
// versions are still read; a quote that was not verified is never published.
// The Tutor is driven by a script of tool calls, one script per project, keyed by a sentinel in its goal.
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
/** The Tutor actions scripted for a project, keyed by a sentinel in its goal: the Tutor's context carries the goal, so no turn of another project takes them. */
const tutorScripts = new Map<string, object[]>();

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
// At level 2 (multiple choice is a level-1 format) the controlled generator writes a completion without options on the same question.
const level2Item = {
  itemId: 'e15-item-l2', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'none', difficultyBand: 'intermediate',
  level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'] }],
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

// A project with two independent nodes, a ready pool item on «joins», an active session on «joins» and one administered exercise;
// `script` takes the next Tutor actions of this project.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string; script: object[] }> {
  const key = crypto.randomUUID();
  const script: object[] = [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } }];
  tutorScripts.set(key, script);
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Join e subquery ${key}`, expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
  const sessionId = activation.refs.sessionId!;
  await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1 });
  const view = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises?.length ?? 0) > 0, 'Exercise missing.');
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId, script };
}

describe('I06 acceptance: the tester reads why a challenge was raised, kept or lowered, as stored before the outcome', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as { itemId?: string; level?: number; draft?: object } : {};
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
          const next = [...tutorScripts].find(([key]) => body.includes(key))?.[1].shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        // An item at the level asked for: after a pass the code serves the next level of the target.
        else if (name === 'submit_exercise_draft') output = { item: { ...(preparation.level === 2 ? level2Item : poolItem), itemId: preparation.itemId } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i06@example.test', password: 'a-long-i06-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'i06@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  /** Sends a learner message, lets the scripted Tutor propose an exercise, and returns the new exercise. */
  async function nextExercise(id: string, sessionId: string, script: object[], text: string, learnerRequest?: { kind: string; quote: string }) {
    const known = new Set(((await client.getProject(id)).exercises ?? []).map(({ exerciseId }) => exerciseId));
    script.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Un’altra prova.' }, ...(learnerRequest ? { learnerRequest } : {}) } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
    const shown = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((entry) => !known.has(entry.exerciseId)), 'The Tutor did not administer a new exercise.', 120_000);
    return shown.exercises!.find((entry) => !known.has(entry.exerciseId))!.exerciseId;
  }
  async function answerEasily(id: string, exerciseId: string) {
    const response = (await client.getExercise(id, exerciseId)).item?.type === 'completion'
      ? { type: 'completion' as const, answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] }
      : { type: 'multiple_choice' as const, selectedOptionIds: ['o1'] };
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    // The Tutor's turn on the outcome takes the next scripted action (as in E19): the script and the next message wait until it is over.
    await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The turn on the outcome did not finish.');
  }

  const explanationUrl = (id: string, exerciseId: string) => `${environment.baseUrl}/api/projects/${id}/tester/selections/${exerciseId}`;
  async function explanationOf(id: string, exerciseId: string): Promise<Explanation> {
    const response = await authenticatedFetch(explanationUrl(id, exerciseId));
    expect(response.status).toBe(200);
    return await response.json() as Explanation;
  }

  it('explains a choice in words, in the order the rules were applied, identically before and after the outcome, without Elo as a criterion', async () => {
    const { id, exerciseId } = await administered('Spiegazione della scelta');
    const before = await explanationOf(id, exerciseId);
    expect(before.policyVersion).toBeTruthy();
    expect(before.candidateItemId).toBeTruthy();
    expect(before.steps.length).toBeGreaterThan(0);
    // The applied rule is the one the explanation names, and every step is a sentence.
    expect(before.steps.filter((step) => step.applied).map((step) => step.rule)).toContain(before.ruleApplied);
    for (const step of before.steps) expect(step.text.trim().length).toBeGreaterThan(10);
    // Elo is never a rule that moves the band.
    expect(before.steps.map((step) => `${step.rule} ${step.text}`).join('\n')).not.toMatch(/\belo\b/i);

    await answerEasily(id, exerciseId);
    expect(await explanationOf(id, exerciseId)).toEqual(before);
  }, 400_000);

  it('reports the quote of a verified request or why it was ignored, never publishing an unverified quote, and is not readable with the tester view off', async () => {
    const { id, sessionId, exerciseId, script } = await administered('Richiesta spiegata');
    await answerEasily(id, exerciseId);
    const ignored = await nextExercise(id, sessionId, script, 'Va bene.', { kind: 'less_load', quote: 'mai detta' });
    const ignoredDetail = await explanationOf(id, ignored);
    expect(ignoredDetail.learnerRequest).toEqual({ status: 'ignored', kind: 'less_load', quote: '', reason: 'quote_not_found' });
    // FIXI06 P7: a quote that was not verified is not published, in the detail and in the list.
    expect(JSON.stringify(ignoredDetail)).not.toContain('mai detta');
    expect(JSON.stringify((await client.getTesterSelections(id)).selections.find((entry) => entry.exerciseId === ignored)!)).not.toContain('mai detta');
    await answerEasily(id, ignored);
    const verified = await nextExercise(id, sessionId, script, 'Vorrei qualcosa di più leggero.', { kind: 'less_load', quote: 'qualcosa di più leggero' });
    expect((await explanationOf(id, verified)).learnerRequest).toMatchObject({ status: 'verified', quote: 'qualcosa di più leggero' });

    // FIX2I06 R2: a tester tab still running the client before the fix validates `learnerRequest` with the schema it had: a string `quote`
    // for both the verified and the ignored request. The list and the detail must stay readable by it.
    const acceptedByPreviousClient = (request: { status: string } & Record<string, unknown>): boolean => {
      const keys = Object.keys(request).sort().join(',');
      if (request.status === 'none') return keys === 'status';
      if (request.status === 'verified') return keys === 'kind,quote,status' && typeof request.quote === 'string';
      return request.status === 'ignored' && keys === 'kind,quote,reason,status' && typeof request.quote === 'string';
    };
    const all = (await client.getTesterSelections(id)).selections;
    for (const exerciseOfInterest of [ignored, verified]) {
      expect(acceptedByPreviousClient((await explanationOf(id, exerciseOfInterest)).learnerRequest)).toBe(true);
      expect(acceptedByPreviousClient(all.find((entry) => entry.exerciseId === exerciseOfInterest)!.learnerRequest)).toBe(true);
    }

    await client.setTesterView({ active: false });
    try {
      expect([403, 404]).toContain((await authenticatedFetch(explanationUrl(id, verified))).status);
    } finally {
      await client.setTesterView({ active: true });
    }
  }, 400_000);

  /** The fields of `selection` in the protocol-1 contract (`ExerciseSelectionRecordSchema` of the first parent of the I06 merge): no other is allowed. */
  const PROTOCOL_1_SELECTION_FIELDS = ['policyVersion', 'targetId', 'targetRevision', 'level', 'recentEvidenceIds', 'learnerRequest', 'requestedBand', 'availability', 'ruleApplied', 'notes', 'candidateItemId', 'candidatePoolItemVersion', 'selectedBand'];

  it('FIXI06 P1: the selection of an administered exercise carries only protocol-1 fields, in the view, in the snapshot and in the event, and the tester still reads the signals', async () => {
    const { id, exerciseId } = await administered('Protocollo 1');
    const outsideProtocol = (selection: object | undefined) => Object.keys(selection ?? {}).filter((field) => !PROTOCOL_1_SELECTION_FIELDS.includes(field));
    const view = await client.getExercise(id, exerciseId);
    expect(view.selection).toBeDefined();
    expect(outsideProtocol(view.selection)).toEqual([]);
    expect(outsideProtocol((await client.getProject(id)).exercises!.find((entry) => entry.exerciseId === exerciseId)!.selection)).toEqual([]);
    const history = await client.getProjectEventHistory(id, undefined, 100);
    const administeredEvents = history.events.filter((event) => event.type === 'exercise_administered');
    expect(administeredEvents.length).toBeGreaterThan(0);
    for (const event of administeredEvents) expect(outsideProtocol((event.data as { selection?: object }).selection)).toEqual([]);
    // The tester surface reads the recall and the ceiling from the stored decision.
    const explained = await explanationOf(id, exerciseId);
    expect(explained.steps.map((step) => step.rule)).toEqual(expect.arrayContaining(['recall_due', 'hard_ceiling']));
  }, 400_000);

  describe('FIXI06: what earlier versions stored is still read', () => {
    // P2 rewrites the stored decision of the exercise, R1 its fact in the history: one administered exercise serves both.
    let stale: { id: string; exerciseId: string };
    beforeAll(async () => {
      stale = await administered('Versioni precedenti');
    }, 400_000);

    it('P2: a decision stored by the first policy version is explained with its candidate and its band fallback, in the list and in the detail', async () => {
      const { id, exerciseId } = stale;
      const stored = {
        status: 'selected', policyVersion: 'productive-difficulty-v1', targetId: 't1', targetRevision: '1', level: 1, recentEvidenceIds: [],
        learnerRequest: { status: 'none' }, observedEloRating: 1500, requestedBand: 'hard', ruleApplied: 'initial_intermediate', notes: ['difficulty_band_unavailable'],
        candidate: { itemId: 'e15-item', difficultyBand: 'intermediate' }, candidatePoolItemVersion: '1', selectedBand: 'intermediate', preparation: null,
      };
      // The question asked after the answer (D09) never changes once the exercise is shown.
      await database.pool.query(`UPDATE exercise_administrations SET selection_decision = $2::jsonb
        || jsonb_strip_nulls(jsonb_build_object('selfAssessment', selection_decision->'selfAssessment')) WHERE id = $1`, [exerciseId, JSON.stringify(stored)]);
      const detail = await explanationOf(id, exerciseId);
      const listed = (await client.getTesterSelections(id)).selections.find((entry) => entry.exerciseId === exerciseId)!;
      for (const explained of [detail, listed]) {
        expect(explained).toMatchObject({ candidateItemId: 'e15-item', availability: 'band_unavailable', policyVersion: 'productive-difficulty-v1' });
        expect(explained.steps.map((step) => step.rule)).toEqual(expect.arrayContaining(['candidate_choice', 'band_availability']));
      }
    }, 120_000);

    it('R1 (FIX2I06): a fact stored with the selection fields of the earlier version is still read, in the history and in the stream, without them', async () => {
      const { id, exerciseId } = stale;
      const history = await client.getProjectEventHistory(id, undefined, 100);
      const fact = history.events.find((event) => event.type === 'exercise_administered' && (event.data as { exerciseId?: string }).exerciseId === exerciseId)!;
      expect(fact).toBeDefined();
      // The version that wrote it kept the recall and the ceiling in the public selection record.
      await database.pool.query(
        `UPDATE project_events SET data = jsonb_set(data, '{selection}', (data->'selection') || '{"recallDue": false, "hardCeiling": false}'::jsonb) WHERE project_id = $1 AND seq = $2`,
        [id, fact.seq],
      );
      const reread = await client.getProjectEventHistory(id, undefined, 100);
      const stored = reread.events.find((event) => event.seq === fact.seq)!;
      expect(stored.type).toBe('exercise_administered');
      expect(Object.keys((stored.data as { selection: object }).selection)).not.toEqual(expect.arrayContaining(['recallDue']));
      expect(JSON.stringify(stored)).not.toMatch(/hardCeiling|recallDue/);
      // The stream from the cursor just before it delivers the fact itself, not a resync.
      const controller = new AbortController();
      const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/events?after=${fact.seq - 1}`, { signal: controller.signal });
      const reader = response.body!.getReader();
      let text = '';
      const deadline = Date.now() + 60_000;
      while (!text.includes(`id: ${fact.seq}\n`) && !text.includes('event: resync') && Date.now() < deadline) {
        const chunk = await reader.read();
        if (chunk.done) break;
        text += new TextDecoder().decode(chunk.value);
      }
      controller.abort();
      expect(text).toContain(`id: ${fact.seq}\nevent: exercise_administered`);
      expect(text).not.toMatch(/hardCeiling|recallDue/);
    }, 120_000);
  });
});

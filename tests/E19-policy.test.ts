// E19 API tests of the selection policy fed by the real signals of the trial: Postgres, web and worker are real; the model provider
// is the controlled boundary. The Tutor is a script of tool calls; the exercise it proposes is chosen by the code, and the decision
// the code stored with it is read from the public view of the exercise and from the public history.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt, ExerciseSelectionRecord } from '../packages/contract/src/index';
import { createDatabase, probeExerciseAdministration, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

interface ItemInfo { level: 1 | 2; band: string; recall: boolean; targetId: string }
interface PreparationRequest { itemId: string; targetId: string; level: 1 | 2; difficultyBand?: string; memoryMeasurement?: 'recall'; draft?: object }

const performanceId = crypto.randomUUID();
const DAY = 24 * 60 * 60 * 1000;
let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let cookie = '';
let now = new Date('2026-03-02T09:00:00.000Z');
const tutorScript: object[] = [];
let tutorRequests = 0;
/** What the controlled generator made, by item: its level, band and recall measurement. */
const made = new Map<string, ItemInfo>();
let recallCounter = 0;
/** While set, the generator fails every preparation for this band (a failed preparation is not retried by the code). */
let failBand: string | null = null;
/** While set, the controlled provider holds its answers (the generator's drafts, the Tutor's turns) until the gate opens. */
let generatorGate: Promise<void> | null = null;
let generatorHeld = 0;
let tutorGate: Promise<void> | null = null;
let tutorHeld = 0;
const gate = () => { let open!: () => void; const promise = new Promise<void>((resolve) => { open = resolve; }); return { promise, open }; };

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const ask = { name: 'ask', args: { conceptId: 'joins', intent: 'Verificare', presentation: { message: 'Cosa ricordi?' }, response: { kind: 'free_text' } } };
const explain = { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Rivediamo la join.' } } };

function itemFor(request: PreparationRequest): object {
  const band = request.difficultyBand ?? 'intermediate';
  const recall = request.level === 2 && (request.memoryMeasurement === 'recall' || recallCounter++ % 2 === 0);
  made.set(request.itemId, { level: request.level, band, recall, targetId: request.targetId });
  const common = { itemId: request.itemId, knowledgeTarget: request.targetId, targetRevision: '1', difficultyBand: band, estimatedDurationSeconds: 45, version: 1, status: 'draft', level: request.level };
  if (request.level === 1) {
    return { ...common, memoryMeasurement: 'none', type: 'multiple_choice', prompt: `Quale join conserva le righe senza corrispondenza a sinistra? (${request.itemId.slice(0, 8)})`,
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] };
  }
  return { ...common, memoryMeasurement: recall ? 'recall' : 'none', type: 'completion', prompt: `La ___ conserva le righe di sinistra (${request.itemId.slice(0, 8)}).`, ordered: true,
    spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], ...(recall ? { measurement: 'recall' } : {}) }] };
}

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

/** A project with two available nodes («joins»: t1, «subquery»: t2, both at required level 2), its pool prepared and a session on «joins». */
async function newProject(topic: string): Promise<{ id: string; sessionId: string }> {
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join e subquery', expectedCapabilities: 'Scrivere query' } });
  const id = project.projectId;
  await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project was not created.');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap was not proposed.');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
  await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.');
  const activation = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
  return { id, sessionId: activation.refs.sessionId! };
}

const focusOf = async (id: string) => (await client.getProject(id)).focus;
const exerciseCount = async (id: string) => ((await client.getProject(id)).exercises ?? []).length;

/** Waits for the Tutor turn that follows: the provider was asked and the conversation is idle again. */
async function turnDone(id: string, requestsBefore: number): Promise<void> {
  await eventually(async () => tutorRequests, (count) => count > requestsBefore, 'The Tutor was not asked.');
  await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The turn did not finish.');
}

/**
 * The learner writes `text` and the scripted Tutor proposes an exercise on t1. Returns the new exercise, or null when the code refused it
 * (the script then asks, as the Tutor would after the refusal).
 */
async function propose(id: string, text: string | null, learnerRequest?: { kind: string; quote: string }): Promise<string | null> {
  const known = new Set(((await client.getProject(id)).exercises ?? []).map(({ exerciseId }) => exerciseId));
  const requests = tutorRequests;
  tutorScript.length = 0;
  tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' }, ...(learnerRequest ? { learnerRequest } : {}) } }, ask);
  const focus = await focusOf(id);
  if (text === null) await client.startTutor(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
  else await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text });
  await turnDone(id, requests);
  const after = ((await client.getProject(id)).exercises ?? []).find(({ exerciseId }) => !known.has(exerciseId));
  return after?.exerciseId ?? null;
}

/** The learner says something and the Tutor answers with `reply`: a real explanation, or a question. */
async function converse(id: string, text: string, reply: object): Promise<void> {
  const requests = tutorRequests;
  tutorScript.length = 0;
  tutorScript.push(reply);
  const focus = await focusOf(id);
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text });
  await turnDone(id, requests);
}

/** Answers the open exercise and waits for the evaluation and for the Tutor's turn on the outcome, which only asks. */
async function answer(id: string, exerciseId: string, how: { correct: boolean; difficulty: 'easy' | 'effortful' | 'very_hard' | 'cannot_say' }): Promise<void> {
  const view = await client.getExercise(id, exerciseId);
  const info = made.get(view.item!.itemId)!;
  const response = info.level === 1
    ? { type: 'multiple_choice' as const, selectedOptionIds: [how.correct ? 'o1' : 'o2'] }
    : { type: 'completion' as const, answers: [{ spaceId: 's1', value: how.correct ? 'LEFT JOIN' : 'RIGHT JOIN' }] };
  if (tutorScript.length === 0) tutorScript.push(ask);
  const requests = tutorRequests;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
  await eventually(() => client.getExercise(id, exerciseId), (current) => current.phase === 'difficulty_pending', 'Difficulty phase missing.');
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: how.difficulty });
  await eventually(() => client.getExercise(id, exerciseId), (current) => current.phase === 'evaluated', 'Evaluation did not complete.');
  await turnDone(id, requests);
  tutorScript.length = 0;
}

async function selectionOf(id: string, exerciseId: string): Promise<ExerciseSelectionRecord> {
  const selection = (await client.getExercise(id, exerciseId)).selection;
  expect(selection).toBeDefined();
  return selection!;
}

const itemOf = async (id: string, exerciseId: string): Promise<string> => (await client.getExercise(id, exerciseId)).item!.itemId;

/** The selection decision a public event of the exercise carries (an object with `ruleApplied`, as the engine stores it). */
async function historyDecisionOf(id: string, exerciseId: string): Promise<Record<string, unknown>> {
  const find = (value: unknown): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    if ('ruleApplied' in value) return value as Record<string, unknown>;
    for (const child of Object.values(value)) {
      const found = find(child);
      if (found) return found;
    }
    return undefined;
  };
  const events = [];
  for (let before: number | undefined; ;) {
    const page = await client.getProjectEventHistory(id, before, 100);
    events.push(...page.events);
    if (page.nextBefore === null) break;
    before = page.nextBefore;
  }
  const decision = events.filter((event) => event.refs.exerciseId === exerciseId).map((event) => find(event.data)).find((entry) => entry !== undefined);
  expect(decision).toBeDefined();
  return decision!;
}

/** The pool items of a band the generator made for the project, once admitted. */
async function admittedItems(id: string, band: string): Promise<string[]> {
  const rows = await database.pool.query<{ item_id: string }>("SELECT final_item->>'itemId' AS item_id FROM exercise_preparations WHERE project_id=$1 AND difficulty_band=$2 AND status='admitted' ORDER BY work_id", [id, band]);
  return rows.rows.map((row) => row.item_id);
}
const preparations = async (id: string, band: string): Promise<{ status: string }[]> =>
  (await database.pool.query<{ status: string }>('SELECT status FROM exercise_preparations WHERE project_id=$1 AND difficulty_band=$2 ORDER BY work_id', [id, band])).rows;

describe('E19 policy over the real signals of the trial', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        if (input.model === 'tutor' && tutorGate) { tutorHeld += 1; await tutorGate; }
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const preparation: Partial<PreparationRequest> = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('')) as Partial<PreparationRequest> : {};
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
          tutorRequests += 1;
          const next = (tutorScript.shift() ?? explain) as { name: string; args: object };
          name = next.name;
          output = next.args;
        }
        else if (name === 'submit_exercise_draft') {
          if (generatorGate) { generatorHeld += 1; await generatorGate; }
          if (failBand !== null && (preparation.difficultyBand ?? 'intermediate') === failBand) { response.writeHead(500); response.end('provider unavailable'); return; }
          output = { item: itemFor(preparation as PreparationRequest) };
        }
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e19-policy@example.test', password: 'a-long-e19-policy-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed; }
  }, 60_000);

  /** The level 1 pass of «t1» is recorded: the code asks level 2, the required one, where the bands of the trial climb. */
  const atRequiredLevel = (id: string) => seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
  /** Waits until `count` more level 2 items of «t1» are in the pool. */
  async function moreLevelTwoItems(id: string, count: number): Promise<void> {
    const extra: AcceptedReceipt[] = [];
    for (let index = 0; index < count; index += 1) extra.push(await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 2 }));
    await eventually(() => client.getProject(id), (snapshot) => extra.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted')), 'The new level 2 items were not prepared.');
  }

  it('D04: offers a first step after Non lo so and keeps the level and band for the next request', async () => {
    const { id } = await newProject('Ripartenza dopo una rinuncia');
    const seeded = await atRequiredLevel(id);
    await moreLevelTwoItems(id, 2);
    const exerciseId = (await propose(id, null))!;
    const first = await selectionOf(id, exerciseId);
    const before = tutorRequests;
    tutorScript.splice(0, tutorScript.length, ask, explain);
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'dont_know' } });
    await turnDone(id, before);
    const project = await client.getProject(id);
    expect(project.conversation!.entries.at(-1)?.text).toContain('parti dalla consegna');
    expect(project.conversation!.entries.some((entry) => entry.text === ask.args.presentation.message)).toBe(false);
    expect(new Set(project.exercises?.map((entry) => entry.exerciseId))).toEqual(new Set([seeded, exerciseId]));
    expect(await client.getExercise(id, exerciseId)).toMatchObject({ evidence: { outcome: 'fail' } });
    const next = (await propose(id, 'Un altro esercizio.'))!;
    expect(await selectionOf(id, next)).toMatchObject({ level: first.level, ruleApplied: 'non_pass_keeps_band', requestedBand: first.selectedBand });
  }, 120_000);

  it('follows the declared difficulty and the missing data, never repeating the item just used, and honours only quoted requests', async () => {
    const { id } = await newProject('Segnali della prova');
    await atRequiredLevel(id);
    // A passed item does not come back: enough level 2 items for the trial below.
    await moreLevelTwoItems(id, 3);
    const first = (await propose(id, null))!;
    const firstSelection = await selectionOf(id, first);
    expect(firstSelection).toMatchObject({ ruleApplied: 'initial_intermediate', requestedBand: 'intermediate', availability: 'requested_band', learnerRequest: { status: 'none' } });
    expect(firstSelection.policyVersion).toBeTruthy();
    // The decision is public before the answer, with its policy version, signals and rule, and the outcome never rebuilds it.
    const decided = await historyDecisionOf(id, first);
    expect(decided).toMatchObject({ targetId: 't1', level: 2, learnerRequest: { status: 'none' } });
    expect(decided.policyVersion).toBeTruthy();
    expect(decided.ruleApplied).toBeTruthy();
    const items = [await itemOf(id, first)];

    // A pass declared «Facile» raises the band. It also makes t1 learned (level 2 is the required one): at the hard ceiling (no hard item
    // yet) a learned target is not asked for more, so the choice moves to the intermediate band without generating anything. The fallback
    // that asks a new hard item is proved by «at the hard ceiling…».
    await answer(id, first, { correct: true, difficulty: 'easy' });
    expect(await selectionOf(id, first)).toEqual(firstSelection);
    expect(await historyDecisionOf(id, first)).toEqual(decided);
    const second = (await propose(id, 'Avanti con la prossima.'))!;
    expect(await selectionOf(id, second)).toMatchObject({ level: 2, ruleApplied: 'easy_pass_increases_band', requestedBand: 'hard', selectedBand: 'intermediate', availability: 'no_new_item', notes: ['no_new_item'] });
    expect((await selectionOf(id, second)).recentEvidenceIds).toHaveLength(1);
    // I06: the band rule is told as applied, and the explanation does not name the rating that was recorded.
    await enableTesterView();
    const raised = await client.getTesterSelection(id, second);
    expect(raised.steps.find((step) => step.kind === 'band')).toMatchObject({ rule: 'easy_pass_increases_band', applied: true });
    expect(JSON.stringify(raised)).not.toMatch(/\belo\b|rating/i);
    items.push(await itemOf(id, second));
    expect(await preparations(id, 'hard')).toEqual([]);

    // A pass that took effort keeps the band.
    await answer(id, second, { correct: true, difficulty: 'effortful' });
    const third = (await propose(id, 'Ancora una.'))!;
    expect(await selectionOf(id, third)).toMatchObject({ ruleApplied: 'pass_keeps_band', requestedBand: 'intermediate', availability: 'requested_band' });
    items.push(await itemOf(id, third));

    // A fail keeps the band too; Elo is recorded but decides nothing.
    await answer(id, third, { correct: false, difficulty: 'very_hard' });
    const fourth = (await propose(id, 'Riproviamo.'))!;
    expect(await selectionOf(id, fourth)).toMatchObject({ ruleApplied: 'non_pass_keeps_band', requestedBand: 'intermediate' });
    items.push(await itemOf(id, fourth));

    // A pass whose difficulty is missing is not a pass declared easy: the band is kept and never lowered.
    await answer(id, fourth, { correct: true, difficulty: 'cannot_say' });
    const fifth = (await propose(id, 'Andiamo avanti.'))!;
    expect(await selectionOf(id, fifth)).toMatchObject({ ruleApplied: 'pass_keeps_band', requestedBand: 'intermediate' });
    items.push(await itemOf(id, fifth));
    items.forEach((item, index) => { if (index > 0) expect(item).not.toBe(items[index - 1]); });

    // A request that quotes an earlier message, not one written since the last exercise, is ignored with its reason.
    await answer(id, fifth, { correct: true, difficulty: 'effortful' });
    // A passed item does not come back: the level 2 intermediate items are all passed now, so new ones are prepared for what follows.
    await moreLevelTwoItems(id, 3);
    const stale = (await propose(id, 'Va bene così.', { kind: 'more_challenge', quote: 'Andiamo avanti' }))!;
    expect(await selectionOf(id, stale)).toMatchObject({ learnerRequest: { status: 'ignored', reason: 'quote_not_found' }, ruleApplied: 'pass_keeps_band' });
    await answer(id, stale, { correct: true, difficulty: 'effortful' });

    // A quoted request for more challenge raises the band, one for less load lowers it, and each is stored as a signal of the choice.
    const more = (await propose(id, 'Mi va una sfida più alta adesso.', { kind: 'more_challenge', quote: 'sfida più alta' }))!;
    expect(await selectionOf(id, more)).toMatchObject({ learnerRequest: { status: 'verified', kind: 'more_challenge' }, ruleApplied: 'learner_more_challenge', requestedBand: 'hard' });
    await answer(id, more, { correct: true, difficulty: 'effortful' });
    const less = (await propose(id, 'Preferisco qualcosa di più leggero.', { kind: 'less_load', quote: 'qualcosa di più leggero' }))!;
    const lowered = made.get(await itemOf(id, more))!.band === 'hard' ? 'intermediate' : 'easy';
    expect(await selectionOf(id, less)).toMatchObject({ learnerRequest: { status: 'verified', kind: 'less_load' }, ruleApplied: 'learner_less_load', requestedBand: lowered });
  }, 900_000);

  it('blocks the exercise after two non-passes, keeps it blocked through a change of session, and frees it with an explanation or a quoted request', async () => {
    const { id } = await newProject('Errore persistente');
    const first = (await propose(id, null))!;
    await answer(id, first, { correct: false, difficulty: 'very_hard' });
    const second = (await propose(id, 'Un altro tentativo.'))!;
    expect(second).not.toBeNull();
    await answer(id, second, { correct: false, difficulty: 'very_hard' });

    expect(await propose(id, 'Ci provo ancora.')).toBeNull();
    expect(await exerciseCount(id)).toBe(2);
    const context = await client.getProject(id);
    const before = tutorRequests;
    tutorScript.push({ name: 'explain', args: { conceptId: 'decision', intent: 'critico', presentation: { kind: 'criterio' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: context.focus.activeSessionId!, expectedActivationVersion: context.focus.activationVersion,
      text: 'Ordino le righe per data.', teachBack: { conceptId: 'joins', afterTurnId: context.conversation!.turnId!, critic: 'choice', strategy: 'critico' } });
    await turnDone(id, before);
    expect((await client.getProject(id)).conversation!.entries.at(-1)?.teachBack).toMatchObject({ role: 'critico', move: 'criterio' });
    expect(await propose(id, 'Riprovo la join.')).toBeNull();
    expect(await exerciseCount(id)).toBe(2);
    // Leaving the node and coming back is not help: a new session, the same facts.
    const away = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'subquery', newChat: true });
    const back = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: back.activationVersion, nodeId: 'joins', newChat: true });
    expect(await propose(id, 'Eccomi di nuovo.')).toBeNull();
    expect(await exerciseCount(id)).toBe(2);
    // The same chat (ONECHAT): moved to «subquery», an explanation there is help on «subquery», not on «joins»; back on «joins», the
    // block holds.
    const moving = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: moving.activationVersion, nodeId: 'subquery' });
    await converse(id, 'Spiegami le subquery.', { name: 'explain', args: { conceptId: 'subquery', intent: 'Spiegare', presentation: { message: 'Una subquery è una query dentro un’altra.' } } });
    const returning = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: returning.activationVersion, nodeId: 'joins' });
    expect((await focusOf(id)).activeSessionId).toBe(moving.activeSessionId);
    expect(await propose(id, 'Riproviamo la join.')).toBeNull();
    expect(await exerciseCount(id)).toBe(2);

    // An explanation on the target is help, even when the learner changes session afterwards: the trial starts again from the same band.
    await converse(id, 'Mi rispieghi la join?', explain);
    const other = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: other.activationVersion, nodeId: 'subquery', newChat: true });
    const there = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: there.activationVersion, nodeId: 'joins', newChat: true });
    const helped = (await propose(id, 'Ora riproviamo.'))!;
    expect(helped).not.toBeNull();
    expect(await selectionOf(id, helped)).toMatchObject({ ruleApplied: 'persistent_error_after_help_keeps_band', requestedBand: 'intermediate', notes: ['persistent_error_cleared_by_help'] });

    // Failing again blocks again; a request quoted from the learner passes the block.
    await answer(id, helped, { correct: false, difficulty: 'very_hard' });
    expect(await propose(id, 'Boh.')).toBeNull();
    const requested = (await propose(id, 'Vorrei qualcosa di più leggero, per favore.', { kind: 'less_load', quote: 'qualcosa di più leggero' }))!;
    expect(requested).not.toBeNull();
    expect(await selectionOf(id, requested)).toMatchObject({ ruleApplied: 'learner_less_load', requestedBand: 'easy', learnerRequest: { status: 'verified' } });
    expect((await selectionOf(id, requested)).notes).toContain('persistent_error_cleared_by_request');
  }, 900_000);

  it('at the hard ceiling declares the fallback and asks for a new item without reusing a seen one, and does not ask again while the preparation is unavailable', async () => {
    const { id } = await newProject('Tetto difficile');
    // At level 2 (the required one) a pass would make t1 learned, so the trial climbs with non-passes and the learner's quoted requests,
    // and the target keeps needing evidence.
    await atRequiredLevel(id);
    // No hard item yet: nearest band, and a hard item is requested.
    const second = (await propose(id, 'Più impegnativa, grazie.', { kind: 'more_challenge', quote: 'Più impegnativa' }))!;
    expect(await selectionOf(id, second)).toMatchObject({ level: 2, ruleApplied: 'learner_more_challenge', requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable', notes: ['difficulty_band_unavailable'] });
    // I06: the fallback is told in words, and the explanation does not name the rating that was recorded.
    await enableTesterView();
    const fallback = await client.getTesterSelection(id, second);
    expect(fallback.steps.find((step) => step.kind === 'availability')).toMatchObject({ rule: 'band_availability', applied: true, text: expect.stringMatching(/non disponibile/i) });
    expect(JSON.stringify(fallback)).not.toMatch(/\belo\b|rating/i);
    const [hardOne] = (await eventually(() => admittedItems(id, 'hard'), (rows) => rows.length === 1, 'The hard item was not prepared.'));
    await answer(id, second, { correct: false, difficulty: 'very_hard' });

    // The hard item is new to the learner: it is chosen.
    const third = (await propose(id, 'Voglio una sfida più alta.', { kind: 'more_challenge', quote: 'sfida più alta' }))!;
    expect(await selectionOf(id, third)).toMatchObject({ requestedBand: 'hard', selectedBand: 'hard', availability: 'requested_band', candidateItemId: hardOne });
    await answer(id, third, { correct: false, difficulty: 'very_hard' });

    // After help the band of the hard item is kept: nothing new is left at the ceiling and the target is not learned.
    await converse(id, 'Mi rispieghi la join?', explain);
    const fourth = (await propose(id, 'Ora riproviamo.'))!;
    const ceiling = await selectionOf(id, fourth);
    expect(ceiling).toMatchObject({ requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable', notes: ['persistent_error_cleared_by_help', 'difficulty_band_unavailable'] });
    expect(ceiling.candidateItemId).not.toBe(hardOne);
    expect(made.get(ceiling.candidateItemId!)).toMatchObject({ band: 'intermediate' });
    const hardPool = (await eventually(() => admittedItems(id, 'hard'), (rows) => rows.length === 2, 'A new hard item was not prepared.'));
    const hardTwo = hardPool.find((itemId) => itemId !== hardOne)!;
    await answer(id, fourth, { correct: false, difficulty: 'very_hard' });

    // The generator is unavailable for the hard band: that last preparation failed, nothing is queued again, and no seen item comes back.
    failBand = 'hard';
    try {
      const fifth = (await propose(id, 'Una difficile, per favore.', { kind: 'more_challenge', quote: 'Una difficile' }))!;
      expect(await selectionOf(id, fifth)).toMatchObject({ requestedBand: 'hard', selectedBand: 'hard', candidateItemId: hardTwo });
      await answer(id, fifth, { correct: false, difficulty: 'very_hard' });
      const sixth = (await propose(id, 'Ancora più dura.', { kind: 'more_challenge', quote: 'più dura' }))!;
      expect(await selectionOf(id, sixth)).toMatchObject({ requestedBand: 'hard', availability: 'band_unavailable' });
      await eventually(() => preparations(id, 'hard'), (rows) => rows.some(({ status }) => status === 'failed'), 'The hard preparation did not fail.');
      await answer(id, sixth, { correct: false, difficulty: 'very_hard' });
      const queued = (await preparations(id, 'hard')).length;
      const seventh = (await propose(id, 'E adesso una tosta?', { kind: 'more_challenge', quote: 'una tosta' }))!;
      const unavailable = await selectionOf(id, seventh);
      expect(unavailable).toMatchObject({ requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable' });
      expect(unavailable.notes).toEqual(['persistent_error_cleared_by_request', 'difficulty_band_unavailable', 'verification_unavailable']);
      expect(unavailable.candidateItemId).not.toBe(hardOne);
      expect(unavailable.candidateItemId).not.toBe(hardTwo);
      expect((await preparations(id, 'hard')).length).toBe(queued);
    } finally {
      failBand = null;
    }
  }, 1_200_000);

  it('does not generate when the target already has the evidence it needs: the choice passes to another item', async () => {
    const { id } = await newProject('Target già appreso');
    // At level 2 (the required one), while t1 still needs evidence, a hard item is requested.
    await atRequiredLevel(id);
    const second = (await propose(id, 'Una più difficile.', { kind: 'more_challenge', quote: 'Una più difficile' }))!;
    expect(await selectionOf(id, second)).toMatchObject({ level: 2, requestedBand: 'hard', availability: 'band_unavailable' });
    const [hardOne] = await eventually(() => admittedItems(id, 'hard'), (rows) => rows.length === 1, 'The hard item was not prepared.');
    // One pass at the required level (2) makes t1 learned.
    await answer(id, second, { correct: true, difficulty: 'easy' });
    const third = (await propose(id, 'Ancora più difficile.'))!;
    expect(await selectionOf(id, third)).toMatchObject({ selectedBand: 'hard', candidateItemId: hardOne });
    await answer(id, third, { correct: true, difficulty: 'easy' });

    // The ceiling again, but t1 is learned: no new item is asked for, and the choice goes to another band.
    const queued = (await preparations(id, 'hard')).length;
    const exercises = await exerciseCount(id);
    const fourth = (await propose(id, 'Facile anche questa.'))!;
    const satisfied = await selectionOf(id, fourth);
    expect(satisfied).toMatchObject({ requestedBand: 'hard', selectedBand: 'intermediate', availability: 'no_new_item', notes: ['no_new_item'] });
    expect(satisfied.candidateItemId).not.toBe(hardOne);
    expect(await exerciseCount(id)).toBe(exercises + 1);
    // The administration requests its preparation in its own commit: none was added with it.
    expect((await preparations(id, 'hard')).length).toBe(queued);
  }, 1_200_000);

  it('keeps an overdue level 2 review a recall exercise, by the FSRS due date, whatever the request says', async () => {
    const { id } = await newProject('Richiamo in scadenza');
    // The first exercise is of level 1; its pass moves the study to level 2, whose first passed exercise that measures recall schedules
    // the review (the generator alternates recall and ordinary level 2 items, so one comes within the background pool).
    let scheduled: string | null = null;
    for (let attempt = 0; attempt < 5 && scheduled === null; attempt += 1) {
      const exerciseId = (await propose(id, attempt === 0 ? null : `Un altro, ${attempt}.`))!;
      const itemId = await itemOf(id, exerciseId);
      await answer(id, exerciseId, { correct: true, difficulty: 'effortful' });
      if (made.get(itemId)!.recall) scheduled = itemId;
    }
    expect(scheduled).not.toBeNull();
    const memory = await database.pool.query<{ memory: { status: string; dueAt: string } }>("SELECT memory FROM target_memory_states WHERE project_id=$1 AND target_id='t1'", [id]);
    expect(memory.rows[0]!.memory.status).toBe('scheduled');
    const due = new Date(memory.rows[0]!.memory.dueAt);
    expect(due.getTime()).toBeGreaterThan(now.getTime());
    // A passed item does not come back: new level 2 items, recall and ordinary ones, are prepared for what follows.
    const extra: AcceptedReceipt[] = [];
    for (let index = 0; index < 4; index += 1) extra.push(await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 2 }));
    await eventually(() => client.getProject(id), (snapshot) => extra.every(({ workId }) => snapshot.exercisePreparations?.some((entry) => entry.workId === workId && entry.status === 'admitted')), 'The new level 2 items were not prepared.');

    // Past the FSRS due date the exercise is a recall one, and asking for more challenge keeps it so.
    now = new Date(due.getTime() + DAY);
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    const requested = (await propose(id, 'Mi serve più sfida, per favore.', { kind: 'more_challenge', quote: 'più sfida' }))!;
    const selection = await selectionOf(id, requested);
    expect(selection).toMatchObject({ ruleApplied: 'learner_more_challenge', learnerRequest: { status: 'verified' } });
    expect(selection.notes).not.toContain('recall_not_measured');
    expect(made.get(selection.candidateItemId!)).toMatchObject({ level: 2, recall: true });
    expect(selection.candidateItemId).not.toBe(scheduled);
    // I06: the due review and the request are both read as applied, in the stored order.
    await enableTesterView();
    const explained = await client.getTesterSelection(id, requested);
    expect(explained.steps.find((step) => step.kind === 'recall')).toMatchObject({ rule: 'recall_due', applied: true });
    expect(explained.steps.find((step) => step.kind === 'learner_request')).toMatchObject({ rule: 'learner_request', applied: true, text: expect.stringContaining('più sfida') });
    await answer(id, requested, { correct: true, difficulty: 'effortful' });
    // The pass rescheduled the review: it is due again past the new date.
    const rescheduled = await database.pool.query<{ memory: { dueAt: string } }>("SELECT memory FROM target_memory_states WHERE project_id=$1 AND target_id='t1'", [id]);
    now = new Date(new Date(rescheduled.rows[0]!.memory.dueAt).getTime() + DAY);
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    // The clock moved past the session that was open: sign in again.
    await client.login({ identifier: 'e19-policy@example.test', password: 'a-long-e19-policy-password' });
    await enableTesterView();

    // With no item left that measures recall, the review is declared not measured, and an ordinary item is administered.
    // The last answer can still be filling a slot after restart. Retiring before it settles leaves a fresh recall behind.
    await eventually(() => client.getProject(id), (snapshot) => !snapshot.exercisePreparations?.some((entry) =>
      entry.targetId === 't1' && entry.level === 2 && entry.status === 'pending'), 'The post-answer preparation did not settle.');
    const recallItems = (await database.pool.query<{ item_id: string; level: number }>("SELECT item_id, level FROM exercise_preparations WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=2 AND item_id IS NOT NULL", [id])).rows.filter((row) => made.get(row.item_id)?.recall);
    for (const row of recallItems) {
      await database.pool.query(
        `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
         SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations WHERE project_id=$1 AND status='admitted' AND item_id=$2`, [id, row.item_id]);
    }
    const ordinary = await propose(id, 'Un altro ripasso, grazie.');
    expect(ordinary).not.toBeNull();
    expect((await selectionOf(id, ordinary!)).notes).toContain('recall_not_measured');
    const unmeasured = await client.getTesterSelection(id, ordinary!);
    expect(unmeasured.steps.find((step) => step.kind === 'recall')).toMatchObject({ rule: 'recall_due', applied: false, text: expect.stringMatching(/richiamo non misurato/i) });
  }, 1_200_000);
  const copiesOf = async (id: string, needle: string): Promise<number> => Number((await database.pool.query<{ count: string }>(
    `SELECT count(*) FROM (
       SELECT data::text AS t FROM project_events WHERE project_id=$1
       UNION ALL SELECT selection_decision::text FROM exercise_administrations WHERE project_id=$1
       UNION ALL SELECT raw_output::text FROM provider_attempts WHERE tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id=$1)
       UNION ALL SELECT decision::text FROM exercise_selection_blocks WHERE project_id=$1
       UNION ALL SELECT administration_request::text FROM exercise_preparations WHERE project_id=$1
     ) copies WHERE t LIKE $2`, [id, `%${needle}%`])).rows[0]!.count);

  // One project, one erased session per case: each case quotes, in a later session, words written since the last exercise in a session
  // that is then erased, and each uses words of its own so that the counts of one are not those of another.
  it('erases from the surviving sessions the evidence and the quoted words of an erased session: literal or normalized quotes, a message a return turn delivered, a Tutor reply held past the erase', async () => {
    const { id, sessionId: firstSession } = await newProject('Cancellazione delle citazioni');

    // The evidence and the words of the first session, quoted in the second: gone from the stored decision, its view, the events and the
    // Tutor outputs kept by the attempts of the surviving session, which keep measures, costs and identity of the call. The recent
    // evidence of a choice is of its level: the first exercise is already of level 2, as the one that quotes it.
    // A passed item does not come back: enough level 2 items for the five exercises below, prepared before any exercise of the session
    // that is erased (an item prepared after one derives from it, and goes with it).
    await moreLevelTwoItems(id, 3);
    await atRequiredLevel(id);
    const first = (await propose(id, null))!;
    await answer(id, first, { correct: true, difficulty: 'easy' });
    const evaluated = await client.getExercise(id, first);
    if (evaluated.phase !== 'evaluated') throw new Error('The exercise was not evaluated.');
    const evidenceId = evaluated.evidence.evidenceId;
    await converse(id, 'Vorrei una sfida davvero più alta.', ask);
    await newSession(id);
    const literal = (await propose(id, 'Riprendiamo da qui.', { kind: 'more_challenge', quote: 'sfida davvero più alta' }))!;
    const before = await selectionOf(id, literal);
    expect(before.learnerRequest).toMatchObject({ status: 'verified', quote: 'sfida davvero più alta' });
    expect(before.recentEvidenceIds).toContain(evidenceId);
    type KeptAttempt = { id: string; model_config_id: string; status: string; raw_output: { action: string; args: { learnerRequest?: { quote: string; kind?: string } } } | null; token_usage: unknown };
    const kept = async (ids: readonly string[] | null) => (await database.pool.query<KeptAttempt>(
      "SELECT id, model_config_id, status, raw_output, token_usage FROM provider_attempts WHERE tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id=$1) AND raw_output->>'action'='exercise' AND raw_output->'args'->'learnerRequest' IS NOT NULL ORDER BY id", [id])).rows
      .filter((row) => ids === null || ids.includes(row.id));
    const measures = (rows: KeptAttempt[]) => rows.map((row) => ({ model: row.model_config_id, status: row.status, tokens: row.token_usage, action: row.raw_output?.action, kind: row.raw_output?.args.learnerRequest?.kind }));
    const attemptsBefore = await kept(null);
    expect(attemptsBefore.length).toBeGreaterThan(0);
    expect(await environment.runCli(['erase', '--session', firstSession])).toBe('Session erased.');
    const after = await selectionOf(id, literal);
    expect(JSON.stringify(after)).not.toContain(evidenceId);
    expect(JSON.stringify(after)).not.toContain('sfida davvero');
    const copies = await database.pool.query<{ count: string }>(
      'SELECT count(*) FROM (SELECT data::text AS t FROM project_events WHERE project_id=$1 UNION ALL SELECT selection_decision::text FROM exercise_administrations WHERE project_id=$1) copies WHERE t LIKE $2',
      [id, `%${evidenceId}%`],
    );
    expect(Number(copies.rows[0]!.count)).toBe(0);
    expect(await copiesOf(id, 'sfida davvero')).toBe(0);
    const attemptsAfter = await kept(attemptsBefore.map((row) => row.id));
    expect(measures(attemptsAfter)).toEqual(measures(attemptsBefore));
    expect(attemptsAfter.every((row) => row.raw_output?.args.learnerRequest?.quote === 'cancellato su richiesta')).toBe(true);
    await answer(id, literal, { correct: true, difficulty: 'effortful' });

    // A quote the verification accepted through its normalization (punctuation, spaces and case), not only a literal substring.
    const normalizedSession = await newSession(id);
    await converse(id, 'Mi serve  PIÙ,   prova tosta!', ask);
    await newSession(id);
    const normalized = (await propose(id, 'Riprendiamo da qui.', { kind: 'more_challenge', quote: 'più prova tosta' }))!;
    expect(await selectionOf(id, normalized)).toMatchObject({ learnerRequest: { status: 'verified', quote: 'più prova tosta' } });
    expect(await environment.runCli(['erase', '--session', normalizedSession])).toBe('Session erased.');
    expect(JSON.stringify(await selectionOf(id, normalized))).not.toContain('prova tosta');
    expect(await copiesOf(id, 'prova tosta')).toBe(0);
    await answer(id, normalized, { correct: true, difficulty: 'effortful' });

    // A message the exercise return turn delivered: collected before the exercises of the session cascade away.
    const returnSession = await newSession(id);
    const returned = (await propose(id, null))!;
    await answer(id, returned, { correct: true, difficulty: 'easy' });
    await converse(id, 'Alla fine vorrei un ripasso molto più duro.', ask);
    // The state a message reaches when it waits through the evaluation: the turn that answers the outcome takes it over, and owns it. The
    // exercises of the session cascade away together with that turn and its entries.
    const owned = await database.pool.query(
      "UPDATE tutor_entries SET turn_id = (SELECT id FROM tutor_turns WHERE exercise_id = $2 LIMIT 1) WHERE project_id = $1 AND author = 'learner' AND text LIKE 'Alla fine%'", [id, returned]);
    expect(owned.rowCount).toBe(1);
    await newSession(id);
    const delivered = (await propose(id, 'Riprendiamo da qui.', { kind: 'more_challenge', quote: 'ripasso molto più duro' }))!;
    expect(await selectionOf(id, delivered)).toMatchObject({ learnerRequest: { status: 'verified' } });
    expect(await environment.runCli(['erase', '--session', returnSession])).toBe('Session erased.');
    expect(JSON.stringify(await selectionOf(id, delivered))).not.toContain('ripasso molto');
    expect(await copiesOf(id, 'ripasso molto')).toBe(0);
    await answer(id, delivered, { correct: true, difficulty: 'effortful' });

    // A Tutor reply held past the erase: the erase superseded the turn the reply belongs to, the reply is discarded, and nothing of the
    // erased words remains with it.
    const heldSession = await newSession(id);
    await converse(id, 'Vorrei una prova lunghissima adesso.', ask);
    await newSession(id);
    const known = await exerciseCount(id);
    tutorScript.length = 0;
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' }, learnerRequest: { kind: 'more_challenge', quote: 'prova lunghissima' } } }, ask);
    const hold = gate();
    tutorGate = hold.promise;
    tutorHeld = 0;
    try {
      const focus = await focusOf(id);
      await client.startTutor(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
      await eventually(async () => tutorHeld, (held) => held >= 1, 'The Tutor reply was not held.');
      expect(await environment.runCli(['erase', '--session', heldSession])).toBe('Session erased.');
    } finally {
      tutorGate = null;
      hold.open();
    }
    await eventually(async () => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM tutor_turns WHERE project_id=$1 AND status IN ('accepted','running')", [id])).rows[0]!.count), (open) => open === 0, 'The turn did not end.');
    await eventually(async () => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM provider_attempts WHERE status='sending' AND tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id=$1)", [id])).rows[0]!.count), (sending) => sending === 0, 'The attempt did not end.');
    expect(await copiesOf(id, 'prova lunghissima')).toBe(0);
    expect(await exerciseCount(id)).toBe(known);
  }, 1_200_000);

  /** Takes every admitted item of t1 at `level` out of the pool (a retirement is a fact the selection already honours). */
  async function retireItems(id: string, level: 1 | 2): Promise<void> {
    await database.pool.query(
      `INSERT INTO exercise_item_retirements (project_id, item_id, work_id, reason, note, target_id, target_revision, level, retired_at)
       SELECT project_id, item_id, work_id, 'manual', 'test', target_id, target_revision, level, now() FROM exercise_preparations
       WHERE project_id=$1 AND status='admitted' AND target_id='t1' AND level=$2 AND item_id IS NOT NULL`, [id, level]);
  }
  const blocksOf = async (id: string) => (await database.pool.query<{ tutor_turn_id: string | null; session_id: string | null; decision: Record<string, unknown> }>(
    'SELECT tutor_turn_id, session_id, decision FROM exercise_selection_blocks WHERE project_id=$1 ORDER BY seq, id', [id])).rows;

  it('keeps the learner request through the preparation that follows: a verified request frees the block and the exercise is administered with that decision', async () => {
    const { id } = await newProject('Richiesta nella preparazione');
    const first = (await propose(id, null))!;
    await answer(id, first, { correct: false, difficulty: 'very_hard' });
    const second = (await propose(id, 'Un altro tentativo.'))!;
    await answer(id, second, { correct: false, difficulty: 'very_hard' });
    // Two non-passes: blocked. Nothing in the pool is eligible any more, so the request asks for a preparation instead of an immediate item.
    await retireItems(id, 1);
    // The generator is held: the preparation is still pending when the Tutor turn ends, so the refusal is observed and not raced.
    const hold = gate();
    generatorGate = hold.promise;
    generatorHeld = 0;
    try {
      expect(await propose(id, 'Vorrei qualcosa di più leggero, per favore.', { kind: 'less_load', quote: 'qualcosa di più leggero' })).toBeNull();
      await eventually(async () => generatorHeld, (held) => held >= 1, 'The interactive preparation did not reach the generator.');
      expect(await exerciseCount(id)).toBe(2);
    } finally {
      generatorGate = null;
      hold.open();
    }
    const administered = await eventually(async () => ((await client.getProject(id)).exercises ?? []), (rows) => rows.length === 3, 'The prepared exercise was not administered.');
    const selection = await selectionOf(id, administered[2]!.exerciseId);
    expect(selection).toMatchObject({ ruleApplied: 'learner_less_load', requestedBand: 'easy', learnerRequest: { status: 'verified', kind: 'less_load', quote: 'qualcosa di più leggero' } });
    expect(selection.notes).toContain('persistent_error_cleared_by_request');
  }, 900_000);

  /** The tester view of the account, enabled and on: the reasons of the choices are read from it. */
  async function enableTesterView(): Promise<void> {
    const self = (await client.listAccounts()).find((account) => account.email === 'e19-policy@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }

  /** The active session after leaving the node and coming back: a new session, with the earlier ones still on record. */
  async function newSession(id: string): Promise<string> {
    const away = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'subquery', newChat: true });
    const back = await focusOf(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: back.activationVersion, nodeId: 'joins', newChat: true });
    return (await focusOf(id)).activeSessionId!;
  }

  /** Two non-passes in the first session, then a session that records a request, then a third that asks for it: returns the sessions and the evidence ids. */
  async function twoNonPassesThenRequestElsewhere(topic: string): Promise<{ id: string; first: string; second: string; third: string; evidenceIds: string[] }> {
    const { id, sessionId: first } = await newProject(topic);
    await answer(id, (await propose(id, null))!, { correct: false, difficulty: 'very_hard' });
    await answer(id, (await propose(id, 'Un altro tentativo.'))!, { correct: false, difficulty: 'very_hard' });
    const second = await newSession(id);
    await converse(id, 'Vorrei qualcosa di più leggero davvero.', ask);
    const third = await newSession(id);
    const evidenceIds = (await database.pool.query<{ id: string }>('SELECT id FROM exercise_evidences WHERE project_id=$1', [id])).rows.map((row) => row.id);
    expect(evidenceIds).toHaveLength(2);
    return { id, first, second, third, evidenceIds };
  }

  const barrierKey = 190_019;
  /** A block of the probe is held at its INSERT until the barrier is released: between the decision it computed and the row that keeps it. */
  async function withInsertBarrier<T>(run: (release: () => Promise<void>, blocked: () => Promise<void>) => Promise<T>): Promise<T> {
    await database.pool.query(`CREATE OR REPLACE FUNCTION fix2e19_barrier() RETURNS trigger AS $$ BEGIN PERFORM pg_advisory_lock(${barrierKey}); PERFORM pg_advisory_unlock(${barrierKey}); RETURN NEW; END $$ LANGUAGE plpgsql`);
    await database.pool.query('CREATE TRIGGER fix2e19_barrier BEFORE INSERT ON exercise_selection_blocks FOR EACH ROW EXECUTE FUNCTION fix2e19_barrier()');
    const holder = await database.pool.connect();
    await holder.query('SELECT pg_advisory_lock($1)', [barrierKey]);
    let released = false;
    const release = async () => { if (!released) { released = true; await holder.query('SELECT pg_advisory_unlock($1)', [barrierKey]); } };
    const blocked = async () => { await eventually(async () => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=$1 AND database=(SELECT oid FROM pg_database WHERE datname=current_database())", [barrierKey])).rows[0]!.count), (count) => count >= 1, 'The probe did not reach its insert.'); };
    try {
      return await run(release, blocked);
    } finally {
      await release();
      holder.release();
      await database.pool.query('DROP TRIGGER IF EXISTS fix2e19_barrier ON exercise_selection_blocks');
      await database.pool.query('DROP FUNCTION IF EXISTS fix2e19_barrier()');
    }
  }

  it('saves the decision of a block under the lock of the project, so an erase that runs between its computation and its insert leaves no deleted id behind; a block asked by a Tutor turn no longer current is not kept', async () => {
    const { id, first, second, evidenceIds } = await twoNonPassesThenRequestElsewhere('Blocco e cancellazione concorrente');
    expect(second).not.toBe(first);
    const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id=$1', [id])).rows[0]!.account_id;
    // A turn that is no longer current asks for the block: the answer is the block, its decision is not kept.
    const turnId = (await database.pool.query<{ id: string }>("SELECT id FROM tutor_turns WHERE project_id=$1 AND status='completed' ORDER BY started_at LIMIT 1", [id])).rows[0]!.id;
    // The test process calls the database layer without the harness's coverage switch: the learner's «Lo so già» stands in for coverage.
    expect(await probeExerciseAdministration(database.pool, { accountId, projectId: id, conceptId: 'joins', targetId: 't1', sessionId: second, tutorTurnId: turnId, now: new Date(), alreadyKnown: true })).toMatchObject({ available: false, reason: 'persistent_error' });
    expect(await blocksOf(id)).toEqual([]);
    const probe = () => probeExerciseAdministration(database.pool, { accountId, projectId: id, conceptId: 'joins', targetId: 't1', sessionId: second, now: new Date(), alreadyKnown: true });
    await withInsertBarrier(async (release, blocked) => {
      const probing = probe();
      await blocked();
      const erasing = environment.runCli(['erase', '--session', first]);
      // Either the erase is done (it did not wait for the probe) or it waits for the lock the probe holds.
      await eventually(async () => {
        const waiting = await database.pool.query<{ count: string }>("SELECT count(*) FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%FOR UPDATE%'");
        const settled = await Promise.race([erasing.then(() => true), delay(0).then(() => false)]);
        return settled || Number(waiting.rows[0]!.count) >= 1;
      }, (ready) => ready, 'The erase neither finished nor waited for the lock.');
      await release();
      expect(await probing).toMatchObject({ available: false, reason: 'persistent_error' });
      expect(await erasing).toBe('Session erased.');
    });
    const rows = await blocksOf(id);
    expect(rows).toHaveLength(1);
    for (const evidenceId of evidenceIds) expect(JSON.stringify(rows)).not.toContain(evidenceId);
    expect(await copiesOf(id, evidenceIds[0]!)).toBe(0);
  }, 900_000);

  /** A request is verified against a message of the second session and its preparation is held; the second session is then erased. */
  async function requestLostWhilePreparing(topic: string, extraMessage: string | null): Promise<{ id: string; third: string; release: () => void }> {
    const { id, second, third } = await twoNonPassesThenRequestElsewhere(topic);
    await retireItems(id, 1);
    const hold = gate();
    generatorGate = hold.promise;
    generatorHeld = 0;
    const release = () => { generatorGate = null; hold.open(); };
    try {
      expect(await propose(id, extraMessage ?? 'Mi aiuti con questo.', { kind: 'less_load', quote: 'qualcosa di più leggero' })).toBeNull();
      await eventually(async () => generatorHeld, (held) => held >= 1, 'The interactive preparation did not reach the generator.');
      expect(await copiesOf(id, 'qualcosa di più leggero')).toBeGreaterThan(0);
      // A message written while the exercise is being prepared waits in the queue.
      const focus = await focusOf(id);
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Intanto scrivo ancora una cosa.' });
      expect(await environment.runCli(['erase', '--session', second])).toBe('Session erased.');
    } catch (error) {
      release();
      throw error;
    }
    return { id, third, release };
  }
  const pendingPreparations = async (id: string) => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM exercise_preparations WHERE project_id=$1 AND status='pending'", [id])).rows[0]!.count);
  const queuedMessages = async (id: string) => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM tutor_entries WHERE project_id=$1 AND author='learner' AND delivery_status='queued'", [id])).rows[0]!.count);

  it('does not carry the erased request into the continuation: the placeholder is no quote, even if a surviving message says the same words; the preparation closes, the queue is freed and nothing is administered', async () => {
    const { id, release } = await requestLostWhilePreparing('Continuazione senza segnaposto', 'Scrivo cancellato su richiesta apposta.');
    try {
      expect(await copiesOf(id, 'qualcosa di più leggero')).toBe(0);
      const continuation = await database.pool.query<{ request: { learnerRequest?: unknown } | null }>("SELECT administration_request AS request FROM exercise_preparations WHERE project_id=$1 AND status='pending'", [id]);
      expect(continuation.rows.length).toBeGreaterThan(0);
      for (const row of continuation.rows) expect(row.request?.learnerRequest).toBeUndefined();
    } finally {
      release();
    }
    // The request no longer verifies at the continuation: the work ends in a terminal state and the queued message is released.
    await eventually(() => pendingPreparations(id), (pending) => pending === 0, 'The preparation stayed pending: the work did not end in a terminal state.');
    await eventually(() => queuedMessages(id), (queued) => queued === 0, 'The queued message was not released.');
    await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The conversation did not settle.');
    // No request, two non-passes: nothing is administered on the strength of the placeholder.
    expect(await exerciseCount(id)).toBe(2);
    const failed = await database.pool.query<{ count: string }>("SELECT count(*) FROM work_items WHERE project_id=$1 AND status = 'failed'", [id]);
    expect(Number(failed.rows[0]!.count)).toBe(0);
  }, 900_000);

  it('stores the decision of every block (a persistent error, no new item) as a durable fact, without any administration; I06: the tester view lists the choices and the refused ones with their reasons, equal to the single read, under its access rule', async () => {
    const { id } = await newProject('Decisioni di blocco');
    const first = (await propose(id, null))!;
    await answer(id, first, { correct: false, difficulty: 'very_hard' });
    const second = (await propose(id, 'Un altro tentativo.'))!;
    await answer(id, second, { correct: false, difficulty: 'very_hard' });
    expect(await blocksOf(id)).toEqual([]);
    expect(await propose(id, 'Ci provo ancora.')).toBeNull();
    expect(await exerciseCount(id)).toBe(2);
    const [persistent] = await eventually(() => blocksOf(id), (rows) => rows.length >= 1, 'The block was not stored.');
    expect(persistent).toMatchObject({ decision: { policyVersion: 'productive-difficulty-v5', targetId: 't1', level: 1, ruleApplied: 'persistent_error_blocked', availability: null, blockedReason: 'persistent_error' } });
    expect(persistent!.tutor_turn_id).not.toBeNull();
    expect((persistent!.decision.recentEvidenceIds as string[]).length).toBe(2);
    expect(JSON.stringify(persistent!.decision)).not.toMatch(/elo|rating/i);

    // I06: nothing without a session, nothing with the view off, nothing for what does not exist.
    const path = (suffix: string) => `${environment.baseUrl}/api/projects/${id}/tester/${suffix}`;
    expect((await fetch(path('selections'))).status).toBe(401);
    expect((await fetch(path(`selections/${first}`))).status).toBe(401);
    await client.setTesterView({ active: false }).catch(() => undefined);
    expect((await authenticatedFetch(path('selections'))).status).toBe(403);
    expect((await authenticatedFetch(path(`selections/${first}`))).status).toBe(403);
    await enableTesterView();
    expect((await authenticatedFetch(path(`selections/${crypto.randomUUID()}`))).status).toBe(404);
    expect((await authenticatedFetch(`${environment.baseUrl}/api/projects/${crypto.randomUUID()}/tester/selections`)).status).toBe(404);
    const view = await eventually(() => client.getTesterSelections(id), (read) => read.blocks.length >= 1, 'The block was not listed.');
    expect(view.selections.map((choice) => choice.exerciseId)).toEqual([first, second]);
    expect(view.selections[1]).toMatchObject({ ruleApplied: 'non_pass_keeps_band', learnerRequest: { status: 'none' } });
    expect(await client.getTesterSelection(id, first)).toEqual(view.selections[0]);
    const [block] = view.blocks;
    expect(block).toMatchObject({ ruleApplied: 'persistent_error_blocked', blockedReason: 'persistent_error', learnerRequest: { status: 'none' } });
    expect(block!.candidateItemId).toBeUndefined();
    expect(block!.steps.find((step) => step.kind === 'persistent_error')).toMatchObject({ applied: true });
    expect(block!.steps.map((step) => step.kind)).not.toContain('candidate');
    expect(JSON.stringify(view)).not.toMatch(/\belo\b|rating/i);
    for (const step of [...view.selections, ...view.blocks].flatMap((entry) => entry.steps)) expect(step.text.length).toBeGreaterThan(10);

    // A satisfied target at the hard ceiling with nothing else eligible: «no new item», told apart from an unavailable verification.
    const { id: other } = await newProject('Nessun nuovo esercizio');
    // At level 2 (the required one) a quoted request asks the hard band while t1 still needs evidence: the hard item is prepared.
    await atRequiredLevel(other);
    const one = (await propose(other, 'Più difficile.', { kind: 'more_challenge', quote: 'Più difficile' }))!;
    await eventually(() => admittedItems(other, 'hard'), (rows) => rows.length === 1, 'The hard item was not prepared.');
    // Its pass makes t1 learned; the next pass «Facile» is on the hard item.
    await answer(other, one, { correct: true, difficulty: 'easy' });
    const two = (await propose(other, 'Ancora più difficile.'))!;
    expect(made.get(await itemOf(other, two))).toMatchObject({ band: 'hard' });
    await answer(other, two, { correct: true, difficulty: 'easy' });
    // The level 2 items still eligible are taken out: nothing else is eligible.
    await retireItems(other, 2);
    const shown = await exerciseCount(other);
    expect(await propose(other, 'Facile anche questa.')).toBeNull();
    const stored = await eventually(() => blocksOf(other), (rows) => rows.length >= 1, 'The no-new-item block was not stored.');
    expect(stored.at(-1)).toMatchObject({ decision: { level: 2, availability: 'no_new_item', blockedReason: 'no_new_item', requestedBand: 'hard', notes: ['no_new_item'] } });
    expect(await exerciseCount(other)).toBe(shown);
  }, 1_200_000);

  it('does not declare a background preparation queued on a target under review: the fallback says the verification is unavailable and nothing is queued', async () => {
    const { id } = await newProject('Ripiego su target da rivedere');
    // At level 2 (the required one), t1 still needing evidence. E18 marked its key: no automatic preparation starts there, the interactive
    // request of a waiting learner stays possible.
    await atRequiredLevel(id);
    await database.pool.query("INSERT INTO target_reviews (project_id, target_id, target_revision, level, chain, event_id, marked_at) VALUES ($1, 't1', '1', 2, $3::jsonb, $2, now())", [id, crypto.randomUUID(), JSON.stringify([{ itemId: 'contestato', reason: null, retiredAt: now.toISOString() }])]);
    const queued = (await preparations(id, 'hard')).length;
    const second = (await propose(id, 'Più impegnativa, grazie.', { kind: 'more_challenge', quote: 'Più impegnativa' }))!;
    const fallback = await selectionOf(id, second);
    expect(fallback).toMatchObject({ requestedBand: 'hard', selectedBand: 'intermediate', availability: 'band_unavailable' });
    expect(fallback.notes).toEqual(['difficulty_band_unavailable', 'verification_unavailable']);
    // The administration requests its preparation in its own commit: none was added with it.
    expect((await preparations(id, 'hard')).length).toBe(queued);
  }, 900_000);

  const tutorEntryBarrierKey = 190_020;

  it('FIX3E19: a request whose quote was not found leaves no placeholder a recovery after a restart could verify against a message with the same words', async () => {
    const { id } = await newProject('Segnaposto al riavvio');
    // The learner has written the words of the placeholder, and the Tutor then cites a quote that is nowhere in the project.
    await converse(id, 'Scrivo cancellato su richiesta apposta.', ask);
    tutorScript.length = 0;
    tutorScript.push({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' }, learnerRequest: { kind: 'less_load', quote: 'qualcosa di molto più leggero' } } }, ask);
    const known = await exerciseCount(id);
    // The turn dies between its saved output and its completion: the entry of the Tutor cannot be written until the barrier goes.
    await database.pool.query(`CREATE OR REPLACE FUNCTION fix3e19_barrier() RETURNS trigger AS $$ BEGIN IF NEW.author = 'tutor' THEN PERFORM pg_advisory_lock(${tutorEntryBarrierKey}); PERFORM pg_advisory_unlock(${tutorEntryBarrierKey}); END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await database.pool.query('CREATE TRIGGER fix3e19_barrier BEFORE INSERT ON tutor_entries FOR EACH ROW EXECUTE FUNCTION fix3e19_barrier()');
    const holder = await database.pool.connect();
    await holder.query('SELECT pg_advisory_lock($1)', [tutorEntryBarrierKey]);
    const focus = await focusOf(id);
    const command = { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion, text: 'Provo ancora una volta.' };
    try {
      await client.sendTutorMessage(id, command);
      await eventually(async () => Number((await database.pool.query<{ count: string }>("SELECT count(*) FROM pg_locks WHERE locktype='advisory' AND NOT granted AND objid=$1", [tutorEntryBarrierKey])).rows[0]!.count), (count) => count >= 1, 'The completion did not reach the entry of the Tutor.');
      const saved = await database.pool.query<{ raw_output: { args: { learnerRequest?: { quote: string } } } }>("SELECT raw_output FROM provider_attempts WHERE validation='accepted' AND tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id=$1 AND status='running')", [id]);
      expect(saved.rows[0]?.raw_output.args.learnerRequest?.quote).toBe('cancellato su richiesta');
      await environment.killWeb();
    } finally {
      await holder.query('SELECT pg_advisory_unlock($1)', [tutorEntryBarrierKey]);
      holder.release();
      await database.pool.query('DROP TRIGGER IF EXISTS fix3e19_barrier ON tutor_entries');
      await database.pool.query('DROP FUNCTION IF EXISTS fix3e19_barrier()');
    }
    await environment.restart();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    // The same command recovers the turn from the saved output, without asking the provider again.
    await client.sendTutorMessage(id, command);
    await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The turn did not recover.');
    await eventually(() => exerciseCount(id), (count) => count === known + 1, 'The recovered turn did not administer its exercise.');
    const decision = (await database.pool.query<{ decision: { ruleApplied: string; learnerRequest: { status: string } } }>('SELECT selection_decision AS decision FROM exercise_administrations WHERE project_id=$1 ORDER BY shown_at DESC LIMIT 1', [id])).rows[0]!.decision;
    // The request was never verified: the placeholder is not a quote, whatever message holds the same words.
    expect(decision.learnerRequest.status).not.toBe('verified');
    expect(decision.ruleApplied).toBe('initial_intermediate');
  }, 900_000);

  it('FIX3E19: a refused preparation of one session does not cancel the Tutor turn of another', async () => {
    // The preparation held for the first session loses its request (its source session is erased): at the end it administers nothing.
    const { id, release } = await requestLostWhilePreparing('Turno di un’altra sessione', null);
    const other = await newSession(id);
    const hold = gate();
    tutorGate = hold.promise;
    tutorHeld = 0;
    tutorScript.length = 0;
    tutorScript.push(ask);
    try {
      const focus = await focusOf(id);
      expect(focus.activeSessionId).toBe(other);
      await client.startTutor(id, { commandId: newCommandId(), sessionId: other, expectedActivationVersion: focus.activationVersion });
      await eventually(async () => tutorHeld, (held) => held >= 1, 'The reply of the other session was not held.');
      release();
      await eventually(() => pendingPreparations(id), (pending) => pending === 0, 'The preparation did not settle.');
    } finally {
      tutorGate = null;
      hold.open();
    }
    await eventually(async () => (await client.getProject(id)).conversation?.status, (status) => status === 'idle', 'The turn of the other session did not settle.');
    // Nothing was administered, and the reply of the other session was published, once.
    expect(await exerciseCount(id)).toBe(2);
    const turns = await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE session_id=$1', [other]);
    expect(turns.rows.map((row) => row.status)).toEqual(['completed']);
    const entries = await database.pool.query<{ count: string }>("SELECT count(*) FROM tutor_entries WHERE session_id=$1 AND author='tutor'", [other]);
    expect(Number(entries.rows[0]!.count)).toBe(1);
  }, 900_000);
});

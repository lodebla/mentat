// TUTORCTX: what the Tutor of a study turn knows of the roadmap and of where it starts. The map (`mappa`) gives every node of the roadmap
// with its state, its access and its prerequisites, and the targets of the active node and of its direct neighbours; for each target of
// the active node, how to open it (`partenza`, decided by the code: a problem when the pretest verified its concept or the target has a
// valid pass, an explanation otherwise) and the Tutor's questions in a row that declared it (`domandeDiFila`). A study chat that resumes
// lists the targets the review plan gives to review now (`ripresa.daRipassare`, D14): only the first turn of the resumption may ask on
// them, whatever that turn ends with, and on no other target of their nodes.
// Seam: public API with real Postgres, web and worker, a controlled HTTP provider whose Tutor requests are recorded; the pretest answers
// and the study passes are seeded as the evaluation records them; coverage read from the facts (`coverage: 'recorded'`); the days pass
// on an injected clock.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, readConversation, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, tutorRequestContext, type TestEnvironment } from '../packages/testing/src/index';
import { startEntry, verificationEntry } from '../apps/web/app/verify-concept';
import type { Conversation, ProjectSnapshot } from '../packages/contract/src/index';

type ScriptedTool = { name: string; args: object };
type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content?: string | { text?: string }[] | null }[] };
type MapNode = { id: string; titolo: string; stato: string; accesso: string; prerequisiti: string[]; obiettivi?: MapTarget[] };
type MapTarget = { id: string; pretest: string; livelloSuperato: number | null; partenza?: string; domandeDiFila?: number };
type TutorCall = { message: string; context: Record<string, unknown> };

// basi (b1, b2) ← joins (t1, t2) ← indici (i1) ← report (r1); subquery (s1) stands alone. The Tutor studies «joins»: «basi» and «indici»
// are its neighbours, «report» and «subquery» are not.
const CONCEPTS = [
  { id: 'basi', title: 'Basi di SQL', estimatedMinutes: 30, prerequisiteIds: [] },
  { id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: ['basi'] },
  { id: 'indici', title: 'Indici', estimatedMinutes: 30, prerequisiteIds: ['joins'] },
  { id: 'report', title: 'Report', estimatedMinutes: 30, prerequisiteIds: ['indici'] },
  { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] },
];
const TARGETS = [
  { id: 'b1', conceptId: 'basi', revision: '1', statement: 'Scrivere una SELECT con WHERE', requiredLevel: 2 },
  { id: 'b2', conceptId: 'basi', revision: '1', statement: 'Ordinare con ORDER BY', requiredLevel: 2 },
  { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una LEFT JOIN', requiredLevel: 2 },
  { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare una INNER JOIN', requiredLevel: 2 },
  { id: 'i1', conceptId: 'indici', revision: '1', statement: 'Scegliere un indice', requiredLevel: 2 },
  { id: 'r1', conceptId: 'report', revision: '1', statement: 'Comporre un report', requiredLevel: 2 },
  { id: 's1', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 },
];
const performanceId = randomUUID();
const PASSWORD = 'a-long-tutorctx-password';
const DAY = 86_400_000;

let now = new Date('2026-11-17T10:00:00.000Z');
let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
let generated = 0;
// The scripted Tutor steps, each for the requests whose turn answers the learner message `when` ('' for a turn that answers none, as the
// opening and the resumption): any other request explains its node without declaring a target.
const tutorScript: (ScriptedTool & { when: string })[] = [];
const tutorCalls: TutorCall[] = [];

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const text = (content: string | { text?: string }[] | null | undefined) => typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('');
const ask = (conceptId: string, targetIds: string[], message = 'Che cosa restituisce questa query?'): ScriptedTool =>
  ({ name: 'ask', args: { conceptId, intent: 'Verificare', presentation: { message }, response: { kind: 'free_text' }, targetIds } });

/** The learner message a Tutor turn answers: the last entry of its conversation when the learner wrote it; '' for a return turn. */
function turnMessage(context: Record<string, unknown>): string {
  if ('evento' in context) return '';
  const last = (context.conversation as { entries?: { author?: string; text?: string }[] } | undefined)?.entries?.at(-1);
  return last?.author === 'learner' ? last.text ?? '' : '';
}

const provider = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    const last = text(input.messages.findLast((message) => message.role === 'user')?.content);
    const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
      ? JSON.parse(last) as { itemId?: string; targetId?: string; targetRevision?: string; level?: number; draft?: object } : {};
    let output: unknown;
    if (input.model === 'tutor') {
      const context = tutorRequestContext(body);
      const message = turnMessage(context);
      const index = tutorScript.findIndex((step) => step.when === message);
      // A study turn's context always carries its node (tutorNode).
      const { concept } = context.node as { concept: { id: string } };
      const node = concept.id;
      const next = index >= 0 ? tutorScript.splice(index, 1)[0]! : { name: 'explain', args: { conceptId: node, intent: 'Spiegare', presentation: { message: 'Ecco un esempio.' } } };
      name = next.name;
      output = next.args;
      tutorCalls.push({ message, context });
    } else if (name === 'propose_roadmap') {
      output = { version: '1', concepts: CONCEPTS, targets: TARGETS, performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: CONCEPTS.map(({ id }) => id) }] };
    } else if (name === 'submit_exercise_draft') {
      const targetId = preparation.targetId ?? 'b1';
      output = { item: {
        itemId: preparation.itemId ?? `tutorctx-${++generated}`, knowledgeTarget: targetId, targetRevision: preparation.targetRevision ?? '1',
        memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: preparation.level ?? 2, type: 'completion',
        prompt: `Quale clausola filtra le righe? (${targetId} ${++generated})`, ordered: true,
        spaces: [{ id: 's1', acceptedAnswers: ['WHERE'], measurement: 'recall' }], estimatedDurationSeconds: 45, version: 1, status: 'draft',
      } };
    } else if (name === 'submit_solver_feedback') {
      output = { answer: 'WHERE', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({ id: 'tutorctx', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: {
      tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
    response.write('data: {"id":"tutorctx","object":"chat.completion.chunk","created":1,"model":"tutorctx","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function travel(days: number): Promise<void> {
  now = new Date(now.getTime() + days * DAY);
  await environment.restart();
  cookie = '';
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.login({ identifier: 'tutorctx@example.test', password: PASSWORD });
}

/** A project with the approved roadmap and its background preparations settled. */
async function approvedProject(topic: string): Promise<string> {
  const id = (await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'SQL', expectedCapabilities: 'Scrivere query' } })).projectId;
  await expect.poll(async () => (await client.getProject(id)).status, { timeout: 60_000 }).toBe('ready');
  await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
  await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
  await expect.poll(async () => (await client.getProject(id)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
  await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: (await client.getProject(id)).roadmap!.version! });
  await expect.poll(async () => {
    const preparations = (await client.getProject(id)).exercisePreparations ?? [];
    return preparations.length > 0 && preparations.every((entry) => entry.status !== 'pending');
  }, { timeout: 120_000 }).toBe(true);
  return id;
}

/** The project's conversation settles: no Tutor turn running or queued. */
async function settled(id: string): Promise<void> {
  await expect.poll(async () => (await client.getProject(id)).conversation?.status, { timeout: 120_000 }).toBe('idle');
}

/** A study session on `nodeId` (resumed when `sessionId` is given, else a new chat; a locked node by the learner's request); a new one is opened by the Tutor. */
async function study(id: string, nodeId: string, sessionId?: string, access?: 'learner_request'): Promise<string> {
  const { activationVersion } = (await client.getProject(id)).focus;
  const opened = (await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId, ...(sessionId ? { sessionId } : { newChat: true as const }), ...(access ? { access } : {}) })).refs.sessionId!;
  if (!sessionId) {
    const before = tutorCalls.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId: opened, expectedActivationVersion: activationVersion + 1 });
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
  }
  await settled(id);
  return opened;
}

/** One learner message and the Tutor's settled reply; the context of the turn's first request. */
async function say(id: string, sessionId: string, words: string, script: readonly ScriptedTool[] = []): Promise<Record<string, unknown>> {
  tutorScript.push(...script.map((step) => ({ ...step, when: words })));
  const before = tutorCalls.length;
  await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: words });
  await expect.poll(() => tutorCalls.slice(before).some((call) => call.message === words), { timeout: 120_000 }).toBe(true);
  await settled(id);
  return tutorCalls.slice(before).find((call) => call.message === words)!.context;
}

const mapOf = (context: Record<string, unknown>) => context.mappa as MapNode[];
const targetsOf = (context: Record<string, unknown>, nodeId: string) => new Map(mapOf(context).find(({ id }) => id === nodeId)!.obiettivi!.map((target) => [target.id, target]));

/** A pretest whose questions on `targetIds` were all answered right, as the evaluation records it. */
async function passedPretest(id: string, targetIds: readonly string[]): Promise<void> {
  const accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
  const runId = randomUUID();
  await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at, question_limit) VALUES ($1, $2, 'pretest', 'running', $3, 15)", [runId, id, now]);
  for (const targetId of targetIds) {
    const exerciseId = randomUUID();
    const workId = randomUUID();
    const evaluationRunId = randomUUID();
    const item = { knowledgeTarget: targetId, targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'validated', itemId: `pretest-${exerciseId}`,
      memoryMeasurement: 'none', level: 2, type: 'multiple_choice', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?',
      options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }] };
    await database.pool.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, session_id, target_statement, evaluation_status, answer,
         answered_at, answer_event_id, difficulty_status, perceived_difficulty, difficulty_reported_at, assessment_run_id, test_out)
       VALUES ($1, $2, $3, $4::jsonb, $5, '1', $6, NULL, 'Obiettivo', 'evaluated', $7::jsonb, $6, $8, 'recorded', 'easy', $6, $9, false)`,
      [exerciseId, accountId, id, JSON.stringify(item), targetId, now, JSON.stringify({ kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } }), randomUUID(), runId]);
    await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $4)`,
      [workId, accountId, id, now]);
    await database.pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`, [evaluationRunId, exerciseId, workId, now]);
    await database.pool.query(
      `INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at,
         engine_version, policy_version, created_at, recall_outcome, fsrs_rating, recall_rule_version, scheduler_policy_version)
       SELECT $1, $2, $3, $4, p.id, $5, '1', 'pass', '[]'::jsonb, '{}'::jsonb, $6, 'seeded', 'seeded', $6, 'not_measured', NULL, m.recall_rule_version, m.version
       FROM projects p JOIN memory_policies m ON m.version = p.memory_policy_version WHERE p.id = $7`,
      [randomUUID(), exerciseId, evaluationRunId, accountId, targetId, now, id]);
  }
  await database.pool.query("UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = 'exhausted' WHERE id = $1", [runId, now]);
}

describe('TUTORCTX: the map of the roadmap, where each target starts, the recall at resumption', () => {
  beforeAll(async () => {
    server = provider;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, coverage: 'recorded', clock: { now: () => new Date(now) } });
    database = createDatabase(environment.databaseUrl, 2);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'tutorctx@example.test', password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 600_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server?.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
  }, 60_000);

  it('gives every node with its state, access and prerequisites, the targets of the node and its neighbours only, and opens with a problem the targets of a node the pretest verified', async () => {
    const id = await approvedProject('Mappa e pretest');
    await passedPretest(id, ['t1']);
    await study(id, 'joins');
    const context = await say(id, (await client.getProject(id)).focus.activeSessionId!, 'Iniziamo.');

    expect(context).not.toHaveProperty('connected');
    const map = mapOf(context);
    expect(map.map(({ id: nodeId, titolo, prerequisiti }) => [nodeId, titolo, prerequisiti])).toEqual(CONCEPTS.map((concept) => [concept.id, concept.title, concept.prerequisiteIds]));
    // TUTOR12: every node gives its targets; a node further away than the direct neighbours gives only their id and statement.
    expect(map.filter((node) => node.obiettivi).map(({ id: nodeId }) => nodeId)).toEqual(CONCEPTS.map((concept) => concept.id));
    expect(map.find((node) => node.id === 'report')!.obiettivi).toEqual([{ id: 'r1', enunciato: 'Comporre un report' }]);
    expect(map.find((node) => node.id === 'basi')!.obiettivi!.map((target) => target.id)).toEqual(['b1', 'b2']);
    // Nothing is learned: the roots are open, the node that needs an unlearned chain is blocked.
    const nodes = new Map(map.map((node) => [node.id, node]));
    expect(nodes.get('subquery')).toMatchObject({ stato: 'da iniziare', accesso: 'disponibile' });
    expect(nodes.get('basi')).toMatchObject({ accesso: 'disponibile' });
    expect(nodes.get('report')).toMatchObject({ stato: 'da iniziare', accesso: 'bloccato dai prerequisiti' });
    // The pretest verified «joins»: both its targets start from a problem, even t2, which it never asked.
    const joins = targetsOf(context, 'joins');
    for (const targetId of ['t1', 't2']) expect(joins.get(targetId)).toMatchObject({ pretest: 'verificato', livelloSuperato: null, partenza: 'problema', domandeDiFila: 0 });
    // Only the targets of the active node say how to open them.
    expect(targetsOf(context, 'indici').get('i1')).not.toHaveProperty('partenza');
    expect(targetsOf(context, 'indici').get('i1')).not.toHaveProperty('domandeDiFila');
  }, 600_000);

  it('opens with an explanation a target nothing verified and with a problem one with a valid pass; counts the questions in a row that declared each target', async () => {
    const id = await approvedProject('Partenza e domande');
    // Nothing verifies «basi»: the learner opens «joins» anyway.
    const sessionId = await study(id, 'joins', undefined, 'learner_request');
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't2', at: now });
    const first = targetsOf(await say(id, sessionId, 'Ciao.'), 'joins');
    expect(first.get('t1')).toMatchObject({ pretest: 'non valutato', livelloSuperato: null, partenza: 'spiegazione', domandeDiFila: 0 });
    expect(first.get('t2')).toMatchObject({ livelloSuperato: 1, partenza: 'problema', domandeDiFila: 0 });

    // Two questions in a row that declared t1, then one on t2: the count of t1 breaks, the count of t2 starts. Each context is read
    // before the Tutor's reply to its message.
    await say(id, sessionId, 'Uno.', [ask('joins', ['t1'])]);
    const afterOne = targetsOf(await say(id, sessionId, 'Due.', [ask('joins', ['t1'])]), 'joins');
    expect([afterOne.get('t1')!.domandeDiFila, afterOne.get('t2')!.domandeDiFila]).toEqual([1, 0]);
    const afterTwo = targetsOf(await say(id, sessionId, 'Tre.', [ask('joins', ['t2'])]), 'joins');
    expect([afterTwo.get('t1')!.domandeDiFila, afterTwo.get('t2')!.domandeDiFila]).toEqual([2, 0]);
    const afterSwitch = targetsOf(await say(id, sessionId, 'Quattro.'), 'joins');
    expect([afterSwitch.get('t1')!.domandeDiFila, afterSwitch.get('t2')!.domandeDiFila]).toEqual([0, 1]);
    // An explanation breaks every count.
    const afterExplain = targetsOf(await say(id, sessionId, 'Cinque.'), 'joins');
    expect([afterExplain.get('t1')!.domandeDiFila, afterExplain.get('t2')!.domandeDiFila]).toEqual([0, 0]);
    // So does a `next`, which writes no message.
    await say(id, sessionId, 'Sei.', [ask('joins', ['t1'])]);
    const beforeNext = targetsOf(await say(id, sessionId, 'Sette.', [{ name: 'next', args: { reason: 'objective_met' } }]), 'joins');
    expect(beforeNext.get('t1')!.domandeDiFila).toBe(1);
    const afterNext = targetsOf(await say(id, sessionId, 'Otto.'), 'joins');
    expect(afterNext.get('t1')!.domandeDiFila).toBe(0);
  }, 600_000);

  it('counts the Tutor’s messages back to the last graded exercise, also one the learner started alone, or to the last change of node (LEARNQA)', async () => {
    const id = await approvedProject('Messaggi senza prova');
    const sessionId = await study(id, 'basi');
    // b1 passed at level 1, with a level 2 item ready: the learner can start an exercise on it alone. The seeded pass is no exercise of
    // the chat: it writes no administration event.
    const preparation = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 'b1', level: 2 });
    await expect.poll(async () => (await client.getProject(id)).exercisePreparations?.some((entry) => entry.workId === preparation.workId && entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    // The opening and two replies. Each context is read before the Tutor's reply to its message.
    expect((await say(id, sessionId, 'Uno.')).messaggiSenzaProva).toBe(1);
    expect((await say(id, sessionId, 'Due.')).messaggiSenzaProva).toBe(2);
    expect((await say(id, sessionId, 'Tre.')).messaggiSenzaProva).toBe(3);

    // The learner starts an exercise alone, which no action of the Tutor names: the count starts again after it.
    const tutorEntries = async () => (await client.getProject(id)).conversation!.entries.filter((entry) => entry.author === 'tutor').length;
    const beforeExercise = await tutorEntries();
    expect(beforeExercise).toBe(4);
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 'b1' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'WHERE' }] } } });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await settled(id);
    // The Tutor's messages after the exercise (its comment on the outcome, when it wrote one) are the only ones that count now.
    const sinceExercise = (await tutorEntries()) - beforeExercise;
    expect(sinceExercise).toBeLessThan(2);
    expect((await say(id, sessionId, 'Quattro.')).messaggiSenzaProva).toBe(sinceExercise);

    // The learner moves the chat to «joins»: the new section starts from zero, and counts its own messages only.
    const { activationVersion } = (await client.getProject(id)).focus;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'joins', access: 'learner_request' });
    const before = tutorCalls.length;
    await client.startTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion + 1 });
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(before);
    await settled(id);
    expect(tutorCalls[before]!.context).toMatchObject({ cambioNodo: { daNodo: 'basi', da: 'learner' }, messaggiSenzaProva: 0 });
    expect((await say(id, sessionId, 'Cinque.')).messaggiSenzaProva).toBe(1);
  }, 600_000);

  it('lists at resumption the targets due for review, which only the first turn of the resumption may ask on, and on no other target', async () => {
    const id = await approvedProject('Richiamo alla ripresa');
    // b1 learned through a real study exercise at its required level, with a second ready item for the review to come.
    const basiSession = await study(id, 'basi');
    for (let index = 0; index < 2; index += 1) {
      const preparation = await client.prepareExercise(id, { commandId: newCommandId(), targetId: 'b1', level: 2 });
      await expect.poll(async () => (await client.getProject(id)).exercisePreparations?.some((entry) => entry.workId === preparation.workId && entry.status === 'admitted'), { timeout: 120_000 }).toBe(true);
    }
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 'b1', at: now });
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 'b1' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'WHERE' }] } } });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await expect.poll(async () => (await client.getExercise(id, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    await settled(id);

    // The learner studies «joins» (b2 untouched, «basi» is not learned: by the learner's request), leaves it for «subquery», and comes
    // back a month later: b1 is due.
    const joinsSession = await study(id, 'joins', undefined, 'learner_request');
    const opening = tutorCalls.at(-1)!.context;
    expect(opening).not.toHaveProperty('ripresa');
    const subquerySession = await study(id, 'subquery');
    await travel(30);
    // The Tutor first asks on b2, which nothing gives to review: refused; then on b1.
    tutorScript.push({ ...ask('basi', ['b2'], 'Ricordi come si ordinano le righe?'), when: '' });
    // TUTOR12: the recall question is recorded on its own node, «basi», not on the section of «joins» its entry belongs to.
    const recall = 'Come filtri le righe di una tabella?';
    tutorScript.push({ name: 'ask', args: { ...ask('basi', ['b1'], 'Prima di riprendere: come filtri le righe di una tabella?').args, question: recall,
      response: { kind: 'choice', options: ['Con WHERE', 'Con HAVING'] } }, when: '' });
    const before = tutorCalls.length;
    await study(id, 'joins', joinsSession);
    await expect.poll(() => tutorCalls.slice(before).some((call) => 'ripresa' in call.context), { timeout: 120_000 }).toBe(true);
    await settled(id);
    const resumed = tutorCalls.slice(before).find((call) => 'ripresa' in call.context)!.context;
    expect(resumed.ripresa).toEqual({ sospesaIl: expect.any(String), daRipassare: [{ id: 'basi', titolo: 'Basi di SQL', obiettivi: [{ id: 'b1', enunciato: 'Scrivere una SELECT con WHERE', motivo: 'da ripassare' }] }] });
    // The recall question on b1 was the resumption's reply, after the refusal of the one on b2.
    expect(tutorCalls.length - before).toBe(2);
    const snapshot = await client.getProject(id);
    const conversation = snapshot.conversation!;
    expect(conversation.entries.at(-1)).toMatchObject({ author: 'tutor', action: 'ask', text: expect.stringContaining('come filtri le righe'), nodeId: 'joins', questionNodeId: 'basi',
      options: ['Con WHERE', 'Con HAVING'] });
    await expect(client.rephraseTutorEntry(id, { commandId: newCommandId(), sessionId: joinsSession, entryId: conversation.entries.at(-1)!.entryId,
      expectedActivationVersion: snapshot.focus.activationVersion, choice: 'contrast' })).rejects.toMatchObject({ status: 404 });
    expect(conversation.entries.at(-1)).not.toHaveProperty('feedbackNodeId');
    expect(JSON.stringify(conversation)).not.toContain('come si ordinano');
    const verifyStart = (project: ProjectSnapshot, nodeId: string) => {
      const anchor = verificationEntry(project);
      if (!anchor || anchor === 'assessment') throw new Error('Verification unavailable in the resumed chat');
      return startEntry(project.conversation!.entries, anchor, { kind: 'node', id: nodeId, title: nodeId }, { available: true, turn: null });
    };
    expect([verifyStart(snapshot, 'joins'), verifyStart(snapshot, 'basi')]).toEqual(['fresh', 'recent']);
    // The Tutor's own context (the whole log) has no node of the question apart from its section.
    const asked = await readConversation(database.pool, id, joinsSession, 'all') as Conversation;
    expect(asked.entries.at(-1)?.entryId).toBe(conversation.entries.at(-1)!.entryId);
    expect(asked.entries.filter((entry) => 'questionNodeId' in entry || 'feedbackNodeId' in entry || 'hint' in entry)).toEqual([]);
    // The recall covered nothing on b2: a study exercise on it is still gated.
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 'b2' })).rejects.toMatchObject({ status: 409, details: { conflictType: 'target_not_covered' } });

    // The next turn no longer resumes: a question on «basi» is refused, and the Tutor stays on «joins».
    const next = tutorCalls.length;
    // The learner answers the recall right: the Tutor, back on «joins», records it.
    const answered = await say(id, joinsSession, 'Con WHERE.', [ask('basi', ['b1'], 'E con HAVING?'),
      { name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Giusto: con WHERE. Torniamo alle join.' }, previousAnswer: 'correct' } }]);
    expect(answered).not.toHaveProperty('ripresa');
    expect(answered.domandaAperta).toEqual({ seq: expect.any(Number), domanda: recall, nodeId: 'basi', rispostaOra: true });
    expect(tutorCalls.length - next).toBe(2);
    const answeredProject = await client.getProject(id);
    const confirmed = answeredProject.conversation!.entries;
    expect(JSON.stringify(confirmed)).not.toContain('E con HAVING?');
    expect(confirmed.at(-1)).toMatchObject({ author: 'tutor', action: 'explain', nodeId: 'joins', feedbackNodeId: 'basi' });
    expect(confirmed.at(-1)).not.toHaveProperty('questionNodeId');
    expect([verifyStart(answeredProject, 'joins'), verifyStart(answeredProject, 'basi')]).toEqual(['recent', 'recent']);
    const judged = await readConversation(database.pool, id, joinsSession, 'all') as Conversation;
    expect(judged.entries.at(-1)?.entryId).toBe(confirmed.at(-1)!.entryId);
    expect(judged.entries.filter((entry) => 'questionNodeId' in entry || 'feedbackNodeId' in entry || 'hint' in entry)).toEqual([]);

    // Another resumption whose first turn ends with `next`, which writes no message: the scope of the recall ends with it all the same.
    const toSubquery = tutorCalls.length;
    await study(id, 'subquery', subquerySession);
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(toSubquery);
    await settled(id);
    tutorScript.push({ name: 'next', args: { reason: 'objective_met' }, when: '' });
    const again = tutorCalls.length;
    await study(id, 'joins', joinsSession);
    await expect.poll(() => tutorCalls.slice(again).some((call) => (call.context.ripresa as { daRipassare?: unknown } | undefined)?.daRipassare), { timeout: 120_000 }).toBe(true);
    await settled(id);
    // An operator's erasure of another session moves the project's activation version without resuming this one
    // (`packages/db/src/targeted-erasure.ts`): the recall stays consumed.
    await database.pool.query('UPDATE projects SET activation_version = activation_version + 1 WHERE id = $1', [id]);
    const afterNext = tutorCalls.length;
    const following = await say(id, joinsSession, 'Va bene.', [ask('basi', ['b1'], 'E con LIKE?')]);
    expect(following.ripresa ?? {}).not.toHaveProperty('daRipassare');
    // The solved recall is a question of «basi»: «joins» does not list it.
    expect(following).not.toHaveProperty('domandeRisolte');
    expect(tutorCalls.length - afterNext).toBe(2);
    const later = await client.getProject(id);
    expect(JSON.stringify(later.conversation)).not.toContain('E con LIKE?');
    expect(later.conversation!.entries.at(-1)).not.toHaveProperty('feedbackNodeId');
    expect(verifyStart(later, 'basi')).toBe('fresh');
    // The Tutor may put the whole prompt in the message: the options still give help on «basi».
    await study(id, 'subquery', subquerySession);
    tutorScript.push({ name: 'ask', args: { ...ask('basi', ['b1'], 'Che clausola filtra le righe?').args,
      response: { kind: 'choice', options: ['WHERE', 'ORDER BY'] } }, when: '' });
    await study(id, 'joins', joinsSession);
    const choice = await client.getProject(id);
    expect(choice.conversation!.entries.at(-1)).toMatchObject({ nodeId: 'joins', options: ['WHERE', 'ORDER BY'] });
    expect([verifyStart(choice, 'joins'), verifyStart(choice, 'basi')]).toEqual(['fresh', 'recent']);
    expect(choice.conversation!.entries.at(-1)).not.toHaveProperty('questionText');

    // Back on «basi», the recall solved in the chat of «joins» is one of the node's solved questions.
    const toBasi = tutorCalls.length;
    await study(id, 'basi', basiSession);
    await expect.poll(() => tutorCalls.length, { timeout: 120_000 }).toBeGreaterThan(toBasi);
    expect(tutorCalls[toBasi]!.context.domandeRisolte).toEqual([{ seq: expect.any(Number), domanda: recall }]);
  }, 900_000);
});

// E18: two consecutive contests in one lineage stop automatic replacement and send the target to review; the stop holds for erasure,
// pending, retried and background work, per revision, and a learner waiting on a stopped key gets its own interactive preparation
// (FIXE18, FIX2E18). Harness with a database seam and provider switches to fail or hold one draft.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { createDatabase, requestExercisePreparation, type DatabaseConnection } from '../packages/db/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
const tutorScript: object[] = [];
let database: DatabaseConnection;
let failDrafts = false;
let holdDrafts = false;
const heldDrafts: (() => void)[] = [];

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

describe('FIXE18: the stop of a contest chain holds for erasure, pending, retried and background work, and per revision', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
        const text = typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
        const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision'
          ? JSON.parse(text) as { itemId?: string; draft?: object } : {};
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
          // The return turn after an evaluation (its context carries the `evento`) never takes a scripted step meant for the next project.
          const next = (text.includes('"evento":') ? undefined : tutorScript.shift()) ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
          name = (next as { name: string }).name;
          output = (next as { args: object }).args;
        }
        else if (name === 'submit_exercise_draft') {
          if (failDrafts) { response.writeHead(500); response.end('provider unavailable'); return; }
          output = { item: { ...poolItem, itemId: preparation.itemId } };
        }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
        const reply = () => {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
        response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
        response.end('data: [DONE]\n\n');
        };
        if (holdDrafts && name === 'submit_exercise_draft') heldDrafts.push(reply); else reply();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Provider not listening');

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'e18@example.test', password: 'a-long-e18-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The manual retirement is a tester action (E14): the owner turns the tester view on, as in E14-retirement.
    const self = (await client.listAccounts()).find((account) => account.email === 'e18@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    database = createDatabase(environment.databaseUrl);
  }, 180_000);

  afterAll(async () => {
    // A failed assertion can leave a draft held: answer it so the worker and the provider can close.
    for (const release of heldDrafts.splice(0)) release();
    await database?.pool.end();
    await environment?.close();
    if (server) { server.closeAllConnections(); const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  // Every pass is closed «effortful»: the selection keeps the band of the (intermediate) items and never asks a hard band refill. An «easy»
  // pass would: once that refill is admitted the code keeps choosing between hard items, and an intermediate item the test waits for is
  // never offered (how soon depends on the speed of the worker).
  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('pass');
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  /** Answers an administered exercise correctly and waits for its evaluation. */
  async function pass(id: string, exerciseId: string) {
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
  }

  /** The item that replaced `itemId`, once admitted to the pool. */
  async function replacementOf(id: string, itemId: string): Promise<string> {
    const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.replacesItemId === itemId && entry.status === 'admitted'), 'No admitted replacement.', 120_000);
    return snapshot.exercisePreparations!.find((entry) => entry.replacesItemId === itemId && entry.status === 'admitted')!.itemId!;
  }

  /** Administers t1 L1 until `itemId` is shown, passing every exercise on the way; returns that exercise. */
  async function administerItem(id: string, itemId: string): Promise<string> {
    const shown: string[] = [];
    // The code picks within the band the item never shown first (lowest id first), then the least recently used. Every admitted, not
    // retired item of the pool can come first: the bound follows the pool, not a fixed count.
    const poolSize = ((await client.getProject(id)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted' && entry.itemId && !entry.retirement).length;
    for (let attempt = 0; attempt < 2 * poolSize + 2; attempt += 1) {
      const before = new Set(((await client.getProject(id)).exercises ?? []).map((exercise) => exercise.exerciseId));
      await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
      const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercises ?? []).some((exercise) => !before.has(exercise.exerciseId)), 'No new exercise.', 120_000);
      const exerciseId = snapshot.exercises!.find((exercise) => !before.has(exercise.exerciseId))!.exerciseId;
      const view = await client.getExercise(id, exerciseId);
      await pass(id, exerciseId);
      shown.push(view.item!.itemId);
      if (view.item?.itemId === itemId) return exerciseId;
    }
    const pool = ((await client.getProject(id)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted' && entry.itemId).map((entry) => `${entry.itemId}${entry.retirement ? ' (retired)' : ''}`);
    throw new Error(`Item ${itemId} was never administered. Shown: ${shown.join(', ')}. Pool: ${pool.join(', ')}.`);
  }

  const rows = async <T extends object>(sql: string, values: unknown[]): Promise<T[]> => (await database.pool.query<T>(sql, values)).rows;
  const stopEvents = async (id: string) => (await allEvents(id)).filter((event) => /target_review/.test(event.type));

  /** A second admitted item of t1 L1, asked explicitly (an interactive preparation stays allowed). */
  async function anotherItem(id: string, known: readonly string[]): Promise<string> {
    await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.status === 'admitted' && entry.itemId && !known.includes(entry.itemId) && !entry.replacesItemId && !entry.retirement), 'No other item.', 120_000);
    return snapshot.exercisePreparations!.find((entry) => entry.status === 'admitted' && entry.itemId && !known.includes(entry.itemId) && !entry.replacesItemId && !entry.retirement)!.itemId!;
  }

  /** An evaluated pass on any pool item of t1 L1 outside `excluded`, as the selection offers it. */
  async function otherExercise(id: string, excluded: readonly string[]): Promise<{ exerciseId: string; itemId: string }> {
    const poolSize = ((await client.getProject(id)).exercisePreparations ?? []).filter((entry) => entry.status === 'admitted' && entry.itemId && !entry.retirement).length;
    for (let attempt = 0; attempt < 2 * poolSize + 2; attempt += 1) {
      const before = new Set(((await client.getProject(id)).exercises ?? []).map((exercise) => exercise.exerciseId));
      await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
      const snapshot = await eventually(() => client.getProject(id), (project) => (project.exercises ?? []).some((exercise) => !before.has(exercise.exerciseId)), 'No new exercise.', 120_000);
      const exerciseId = snapshot.exercises!.find((exercise) => !before.has(exercise.exerciseId))!.exerciseId;
      const itemId = (await client.getExercise(id, exerciseId)).item!.itemId;
      await pass(id, exerciseId);
      if (!excluded.includes(itemId)) return { exerciseId, itemId };
    }
    throw new Error('No other item was administered.');
  }

  it('a contested replacement reaches the threshold: no third automatic work, the target is marked for review, nothing is revoked; erasing the session removes the chain reasons and keeps the stop sign', async () => {
    const mark = 'MOTIVO-FIXE18-SENTINELLA';
    const { id, sessionId, exerciseId, itemId: first } = await evaluatedPass('Catena di contestazioni');
    expect((await contest(id, { commandId: newCommandId(), exerciseId, reason: `${mark} uno` })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    const accessBefore = (await client.getProject(id)).focus.access;
    const evaluationsBefore = (await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_completed').length;

    // Two tabs contest the replacement at once: the chain stops once, never queues a third work (the replacement of a contest is queued
    // in the contest's own commit, so its absence is final once both answered).
    const results = await Promise.all([
      contest(id, { commandId: newCommandId(), exerciseId: secondExercise, reason: `${mark} due` }),
      contest(id, { commandId: newCommandId(), exerciseId: secondExercise, reason: `${mark} due` }),
    ]);
    expect(results.some((response) => response.status < 300)).toBe(true);
    await eventually(() => stopEvents(id), (events) => events.length === 1, 'No stop.');
    const stopped = await client.getProject(id);
    expect((stopped.exercisePreparations ?? []).filter((entry) => entry.replacesItemId === second)).toEqual([]);
    expect(stopped.exercisePreparations?.find((entry) => entry.itemId === second)?.retirement).toMatchObject({ reason: 'contested' });
    // The stop is observable once, with the target and the whole chain, and the snapshot shows the target to review.
    const stops = (await allEvents(id)).filter((event) => /chain|target_review/.test(event.type));
    expect(stops).toHaveLength(1);
    for (const reference of ['t1', first, second]) expect(JSON.stringify(stops[0])).toContain(reference);
    expect(JSON.stringify(stopped)).toMatch(/target da rivedere|targetReview/i);
    expect(JSON.stringify(stopped.targetReviews)).toContain(mark);
    // No pedagogical outcome is invented and nothing already granted is revoked.
    expect(stopped.focus.access).toEqual(accessBefore);
    expect((await allEvents(id)).filter((event) => event.type === 'exercise_evaluation_completed')).toHaveLength(evaluationsBefore);

    await environment.runCli(['erase', '--session', sessionId]);

    expect(JSON.stringify(await rows('SELECT chain FROM target_reviews WHERE project_id = $1', [id]))).not.toContain(mark);
    const snapshot = await client.getProject(id);
    expect(JSON.stringify(snapshot)).not.toContain(mark);
    expect(JSON.stringify(await allEvents(id))).not.toContain(mark);
    expect(JSON.stringify(await rows('SELECT data FROM project_events WHERE project_id = $1', [id]))).not.toContain(mark);
    // The stop stays, without text and without the erased exercises.
    expect(snapshot.targetReviews).toEqual([expect.objectContaining({ targetId: 't1', chain: [
      expect.objectContaining({ itemId: first, reason: null, supportDeleted: true }), expect.objectContaining({ itemId: second, reason: null, supportDeleted: true }),
    ] })]);
    expect(JSON.stringify(snapshot.targetReviews)).not.toContain(exerciseId);
    expect(snapshot.focus.access).toEqual(accessBefore);
  }, 900_000);

  it('a replacement failed before the stop cannot be retried after it', async () => {
    const { id, exerciseId, itemId: first } = await evaluatedPass('Riprova dopo lo stop');
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    const third = await anotherItem(id, [first, second]);
    const thirdExercise = await administerItem(id, third);
    failDrafts = true;
    try {
      expect((await contest(id, { commandId: newCommandId(), exerciseId: thirdExercise })).status).toBeLessThan(300);
      await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.replacesItemId === third && entry.status === 'failed'), 'The replacement did not fail.', 120_000);
    } finally { failDrafts = false; }
    const failed = (await client.getProject(id)).exercisePreparations!.find((entry) => entry.replacesItemId === third)!.workId;
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    await eventually(() => stopEvents(id), (events) => events.length === 1, 'No stop.');

    const retried = await client.retryItemReplacement(id, { commandId: newCommandId(), workId: failed }).then(() => null, (error: unknown) => error);
    expect(retried).not.toBeNull();
    expect(((await client.getProject(id)).exercisePreparations ?? []).filter((entry) => entry.retryOfWorkId === failed)).toEqual([]);
  }, 900_000);

  it('a replacement still running when the chain stops is not admitted, and a learner waiting on the stopped key gets its own interactive preparation', async () => {
    // Every pass is «effortful» (see evaluatedPass): no band refill the provider would fail (it always drafts intermediate items) and no
    // failed preparation brings in the E19 rule.
    const { id, exerciseId, itemId: first } = await evaluatedPass('Sostituzione in corso');
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    const { exerciseId: thirdExercise, itemId: third } = await otherExercise(id, [first, second]);
    // Nothing else is being generated: W is the only draft the provider holds below.
    await eventually(() => rows("SELECT work_id FROM exercise_preparations WHERE project_id = $1 AND status = 'pending'", [id]), (running) => running.length === 0, 'Preparations still running.', 120_000);
    // W, the replacement of the third item, is held at the provider while another lineage stops the key.
    holdDrafts = true;
    expect((await contest(id, { commandId: newCommandId(), exerciseId: thirdExercise })).status).toBeLessThan(300);
    await eventually(async () => heldDrafts.length, (held) => held > 0, 'The replacement did not reach the provider.', 120_000);
    holdDrafts = false;
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    await eventually(() => stopEvents(id), (events) => events.length === 1, 'No stop.');
    const pending = (await client.getProject(id)).exercisePreparations!.find((entry) => entry.replacesItemId === third)!;
    expect(pending.status).toBe('pending');
    // The other candidates of the key leave the pool through ordinary retirements (no replacement on a stopped key).
    for (const entry of (await client.getProject(id)).exercisePreparations ?? []) {
      if (entry.status === 'admitted' && entry.itemId && !entry.retirement) await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: entry.itemId, note: 'Fuori dal pool' });
    }
    const project = await client.getProject(id);
    expect(project.exercisePreparations!.filter((entry) => entry.status === 'admitted' && !entry.retirement)).toEqual([]);

    // The probe (a dry run, as the Tutor's availability check) answers as the request will: not with W.
    const connection = await database.pool.connect();
    try {
      await connection.query('BEGIN');
      const accountId = (await connection.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
      const probe = await requestExercisePreparation(connection, { accountId, projectId: id, commandId: newCommandId(), now: new Date(), target: { id: 't1', revision: '1', statement: 'Spiegare una join' }, level: 1, roadmapVersion: project.roadmap!.version, priority: 'interactive', dryRun: true });
      expect(probe).not.toBeNull();
      expect(probe).not.toBe(pending.workId);
    } finally { await connection.query('ROLLBACK'); connection.release(); }

    const known = new Set((await rows<{ work_id: string }>('SELECT work_id FROM exercise_preparations WHERE project_id = $1', [id])).map(({ work_id }) => work_id));
    const before = new Set((project.exercises ?? []).map((exercise) => exercise.exerciseId));
    await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', level: 1 });
    // The request is not tied to W: W stays a background replacement and the request has an interactive preparation of its own.
    expect((await rows<{ priority: string }>('SELECT priority FROM exercise_preparations WHERE work_id = $1', [pending.workId]))[0]!.priority).toBe('background');
    const own = (await rows<{ work_id: string; priority: string; replaces_item_id: string | null }>("SELECT work_id, priority, replaces_item_id FROM exercise_preparations WHERE project_id = $1 AND target_id = 't1' AND level = 1", [id]))
      .filter(({ work_id }) => !known.has(work_id));
    expect(own).toEqual([{ work_id: expect.any(String), priority: 'interactive', replaces_item_id: null }]);
    for (const release of heldDrafts.splice(0)) release();

    // The learner actually receives the exercise; W ends refused by the stop and admits no item.
    await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((exercise) => !before.has(exercise.exerciseId)), 'The learner received no exercise.', 120_000);
    const settled = await eventually(() => client.getProject(id), (snapshot) => snapshot.exercisePreparations!.find((entry) => entry.workId === pending.workId)!.status !== 'pending', 'W did not settle.', 120_000);
    expect(settled.exercisePreparations!.find((entry) => entry.workId === pending.workId)).toMatchObject({ status: 'failed', failure: 'target_under_review', itemId: null });
  }, 900_000);

  it('no background preparation starts on a key under review; an interactive one still can', async () => {
    // A controlled key: «effortful» passes keep the band, so the selection asks no band refill the provider would fail (it always drafts
    // intermediate items). With nothing failed or held on the key, the E19 rule does not decide the interactive requests below.
    const { id, exerciseId, itemId: first } = await evaluatedPass('Refill dopo lo stop');
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    await eventually(() => rows("SELECT work_id FROM exercise_preparations WHERE project_id = $1 AND status = 'pending'", [id]), (running) => running.length === 0, 'Preparations still running.', 120_000);
    expect(await rows("SELECT work_id FROM exercise_preparations WHERE project_id = $1 AND target_id = 't1' AND level = 1 AND unlock_ordinal IS NULL AND status IN ('failed', 'hold')", [id])).toEqual([]);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    await eventually(() => stopEvents(id), (events) => events.length === 1, 'No stop.');
    const project = await client.getProject(id);
    const target = { id: 't1', revision: '1', statement: 'Spiegare una join' };
    const connection = await database.pool.connect();
    try {
      await connection.query('BEGIN');
      const accountId = (await connection.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1 FOR UPDATE', [id])).rows[0]!.account_id;
      const request = () => ({ accountId, projectId: id, commandId: newCommandId(), now: new Date(), target, level: 1 as const, roadmapVersion: project.roadmap!.version });
      const background = () => ({ ...request(), priority: 'background' as const, difficultyBand: 'easy' as const, dryRun: true });
      /** What a real learner's request leaves for the worker: the preparation it created or promoted. */
      const interactive = async () => {
        const workId = await requestExercisePreparation(connection, { ...request(), priority: 'interactive' });
        return workId === null ? null : (await connection.query('SELECT status, priority, replaces_item_id FROM exercise_preparations WHERE work_id = $1', [workId])).rows[0];
      };
      const admissible = { status: 'pending', priority: 'interactive', replaces_item_id: null };
      // The missing-band refill the selection asks for is background work: refused on the stopped key only because of the stop.
      expect(await requestExercisePreparation(connection, background())).toBeNull();
      await connection.query('SAVEPOINT free');
      await connection.query('DELETE FROM target_reviews WHERE project_id = $1', [id]);
      expect(await requestExercisePreparation(connection, background())).not.toBeNull();
      expect(await interactive()).toEqual(admissible);
      await connection.query('ROLLBACK TO SAVEPOINT free');
      // A learner's request (a real one, not a dry run) still gets a preparation the worker admits on the stopped key.
      expect(await interactive()).toEqual(admissible);
    } finally { await connection.query('ROLLBACK'); connection.release(); }
  }, 900_000);

  it('a chain does not cross revisions: a contested replacement of another revision starts a new chain', async () => {
    const { id, exerciseId, itemId: first } = await evaluatedPass('Catena tra revisioni');
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    // The shape a retry after an R10 patch produces: B of revision 2 replaces A of revision 1 (`replacesItemId` = A).
    await database.pool.query("UPDATE exercise_preparations SET target_revision = '2' WHERE project_id = $1 AND item_id = $2", [id, second]);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    await eventually(() => client.getProject(id), (project) => (project.exercisePreparations ?? []).some((entry) => entry.replacesItemId === second), 'The replacement was not queued.', 60_000);
    expect(await stopEvents(id)).toEqual([]);
    expect(await rows('SELECT 1 FROM target_reviews WHERE project_id = $1', [id])).toEqual([]);
  }, 900_000);

  it('a manual retirement does not count: one contest after it still gets an automatic replacement', async () => {
    const { id, itemId: first } = await evaluatedPass('Ritiro manuale e contestazione');
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: first, note: 'Opzioni troppo simili' });
    const second = await replacementOf(id, first);
    const secondExercise = await administerItem(id, second);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: secondExercise })).status).toBeLessThan(300);
    // Only one contest in the lineage: below the threshold of two, the replacement is queued as usual.
    await replacementOf(id, second);
    expect((await allEvents(id)).filter((event) => /chain|target_review/.test(event.type))).toEqual([]);
  }, 900_000);

  it('a manual retirement between two contests breaks the chain: only consecutive contests count', async () => {
    const { id, exerciseId, itemId: first } = await evaluatedPass('Catena interrotta');
    expect((await contest(id, { commandId: newCommandId(), exerciseId, reason: 'Ambigua' })).status).toBeLessThan(300);
    const second = await replacementOf(id, first);
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: second, note: 'Ritiro manuale' });
    const third = await replacementOf(id, second);
    const thirdExercise = await administerItem(id, third);
    expect((await contest(id, { commandId: newCommandId(), exerciseId: thirdExercise, reason: 'Ancora ambigua' })).status).toBeLessThan(300);
    // Two contests in the lineage, but not consecutive: the replacement is queued and no stop is published.
    await replacementOf(id, third);
    expect((await allEvents(id)).filter((event) => /chain|target_review/.test(event.type))).toEqual([]);
    expect((await client.getProject(id)).targetReviews).toBeUndefined();
  }, 900_000);
});

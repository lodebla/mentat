// I05: the statistical signals, the clarifications, the failed replacements and the targets under review of the pool diagnostics, an opening on the
// learner's request counted for the items of the errors that preceded it, and the three public thresholds only. The evidences of the signals are
// the real one of an administered exercise and copies of it written by SQL (an item needs several evidences, and administering the same item
// many times is not what is tested here). The second node depends on the first, so that it can be opened on request.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TesterPoolDiagnosticsView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();
/** The Tutor actions scripted for a project, keyed by a sentinel in its goal: the Tutor's context carries the goal, so no turn of another project takes them. */
const tutorScripts = new Map<string, object[]>();
let generatorCalls = 0;

let database: DatabaseConnection;
/** While set, the Reviewer holds every item it is asked about: a replacement then ends in «sostituzione non riuscita» with this reason. */
let reviewerHolds = false;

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

// A project with «subquery» depending on «joins», a ready pool item on «joins», an active session on «joins» and one administered exercise.
async function administered(topic: string): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const key = crypto.randomUUID();
  tutorScripts.set(key, [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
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
  return { id, sessionId, exerciseId: view.exercises![0]!.exerciseId };
}

describe('I05: the pool diagnostics — signals with their sizes, clarifications, failed replacements, targets under review, openings on request', () => {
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
          concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: ['joins'] }],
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
        else if (name === 'submit_exercise_draft') { generatorCalls += 1; output = { item: { ...(preparation.level === 2 ? level2Item : poolItem), itemId: preparation.itemId } }; }
        else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else if (reviewerHolds) output = { decision: 'hold', rationale: 'Ambiguo.', unresolvedSubstantialIssue: true, item: preparation.draft };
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

    // The configuration carries more than the three thresholds: the diagnostics must still answer with exactly the three, which the SDK
    // (whose contract admits no other field) checks on every read of this file.
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, limits: { poolSignals: { minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2, note: 'campo non pubblico' } } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i05d@example.test', password: 'a-long-i05-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    // The manual retirement is a tester action (E14): the owner turns the tester view on.
    const self = (await client.listAccounts()).find((account) => account.email === 'i05d@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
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
    return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
  }

  const diagnostics = (id: string): Promise<TesterPoolDiagnosticsView> => client.getTesterPoolDiagnostics(id);

  /** Another administration of `itemId` with the evidence the evaluation of it would have written: a copy of the real ones, with the outcome asked for. */
  async function evaluatedCopy(template: { exerciseId: string; evidenceId: string }, itemId: string, outcome: 'pass' | 'fail', answeredAt?: Date): Promise<{ exerciseId: string; evidenceId: string }> {
    const exerciseId = crypto.randomUUID();
    const evidenceId = crypto.randomUUID();
    const connection = await database.pool.connect();
    try {
      await connection.query('CREATE TEMP TABLE sibling AS SELECT * FROM exercise_administrations WHERE id = $1', [template.exerciseId]);
      await connection.query(`UPDATE sibling SET id = $1::uuid, item = jsonb_set(item, '{itemId}', to_jsonb($2::text)), elo_prediction = jsonb_set(elo_prediction, '{predictionId}', to_jsonb($1::text))`, [exerciseId, itemId]);
      await connection.query('INSERT INTO exercise_administrations SELECT * FROM sibling');
      await connection.query('DROP TABLE sibling');
      // The evaluation run the evidence comes from, as another cycle of the same work: an answered exercise is not readable without it.
      const runId = crypto.randomUUID();
      await connection.query('CREATE TEMP TABLE sibling_run AS SELECT * FROM exercise_evaluation_runs WHERE exercise_id = $1 ORDER BY cycle_number DESC LIMIT 1', [template.exerciseId]);
      await connection.query('UPDATE sibling_run SET id = $1::uuid, exercise_id = $2::uuid, cycle_number = (SELECT max(cycle_number) + 1 FROM exercise_evaluation_runs WHERE work_id = sibling_run.work_id)', [runId, exerciseId]);
      await connection.query('INSERT INTO exercise_evaluation_runs SELECT * FROM sibling_run');
      await connection.query('DROP TABLE sibling_run');
      await connection.query('CREATE TEMP TABLE sibling_evidence AS SELECT * FROM exercise_evidences WHERE exercise_id = $1', [template.exerciseId]);
      await connection.query('UPDATE sibling_evidence SET id = $1::uuid, exercise_id = $2::uuid, evaluation_run_id = $4::uuid, outcome = $3, answered_at = COALESCE($5::timestamptz, answered_at)', [evidenceId, exerciseId, outcome, runId, answeredAt ?? null]);
      await connection.query('INSERT INTO exercise_evidences SELECT * FROM sibling_evidence');
      await connection.query('DROP TABLE sibling_evidence');
    } finally {
      connection.release();
    }
    return { exerciseId, evidenceId };
  }

  /** The contestation of an evidence, as a fact (the command would also retire the item and replay Elo, which is not what is read here). */
  async function contestedFact(projectId: string, evidence: { exerciseId: string; evidenceId: string }): Promise<void> {
    await database.pool.query(
      `INSERT INTO evidence_contestations (event_id, project_id, evidence_id, exercise_id, seq, reason, case_record, contested_at) VALUES ($1, $2, $3, $4, 1000000, 'Ambigua', '{}'::jsonb, now())`,
      [crypto.randomUUID(), projectId, evidence.evidenceId, evidence.exerciseId]);
  }

  /** An opening as the learning projection records it: the prerequisite targets it was asked on and when it was granted (FIXI05: its support is not what the reading follows). */
  async function openingOnRequest(projectId: string, targets: { targetId: string; revision: string }[], grantedAt: Date, reason = 'learner_request'): Promise<void> {
    const key = crypto.randomUUID();
    await database.pool.query(
      `INSERT INTO learning_concessions (project_id, fact_type, fact_key, fact) VALUES ($1, 'RelaxedUnlock', $2, $3::jsonb)`,
      [projectId, key, JSON.stringify({ type: 'RelaxedUnlock', id: key, requestId: key, conceptId: 'subquery', prerequisiteId: 'joins', reason, targetCount: targets.length, attemptedTargetCount: targets.length, learnedTargetCount: 0, requiredLearnedTargetCount: 1, grantedAt: grantedAt.toISOString(), roadmapVersion: '1', scope: { prerequisiteTargetRevisions: targets }, support: { attemptedEvidenceIds: [], learnedTargetEvidenceIds: [], pretestOrientationId: null, pretestEvidenceIds: [] }, ruleVersion: 'test' })]);
  }
  /** The moments of the seeded history, on the clock of the services: all after the real pass, `hours` before the sixth hour after it. */
  const hoursBeforeEnd = (hours: number) => new Date(environment.clock.now().getTime() + (6 - hours) * 3_600_000);

  it('compares an active item only with the other active items of its key, on valid evidences, always with the sizes; nothing is retired or changed', async () => {
    const real = await evaluatedPass('Segnalazioni statistiche');
    const { id } = real;
    const key = (await diagnostics(id)).items.find((item) => item.itemId === real.itemId)!;
    const others = (await diagnostics(id)).items.filter((item) => item.itemId !== real.itemId && item.status === 'active' && item.targetId === key.targetId && item.targetRevision === key.targetRevision && item.level === key.level && item.band === key.band);
    expect(others.length).toBeGreaterThanOrEqual(2);
    const [second, third] = others as [typeof others[number], typeof others[number]];

    // First item: one real pass and three fails, answered after the two openings. Second: four passes and one contested fail, which does not count. Third: one fail, and the
    // two openings on request that followed it, on the target of its key.
    const t1 = [{ targetId: key.targetId, revision: key.targetRevision }];
    await evaluatedCopy(real, third.itemId, 'fail', hoursBeforeEnd(5));
    await openingOnRequest(id, t1, hoursBeforeEnd(4));
    await openingOnRequest(id, t1, hoursBeforeEnd(4));
    for (let i = 0; i < 3; i += 1) await evaluatedCopy(real, real.itemId, 'fail', hoursBeforeEnd(3));
    for (let i = 0; i < 4; i += 1) await evaluatedCopy(real, second.itemId, 'pass');
    await contestedFact(id, await evaluatedCopy(real, second.itemId, 'fail'));
    // An opening nobody asked for (the learner was stuck) is not a request, and a request on another target follows none of these errors.
    await openingOnRequest(id, t1, hoursBeforeEnd(2), 'stuck');
    await openingOnRequest(id, [{ targetId: 't2', revision: '1' }], hoursBeforeEnd(1));

    // What a reading must leave as it was, read from the rows: the events, the preparations with their items, the retirements.
    const stored = async () => JSON.stringify([
      (await database.pool.query('SELECT count(*)::int AS n FROM project_events WHERE project_id = $1', [id])).rows,
      (await database.pool.query('SELECT work_id, status, item_id, failure FROM exercise_preparations WHERE project_id = $1 ORDER BY work_id', [id])).rows,
      (await database.pool.query('SELECT item_id FROM exercise_item_retirements WHERE project_id = $1 ORDER BY item_id', [id])).rows,
    ]);
    const before = await stored();
    const read = await diagnostics(id);
    const peerItems = read.items.filter((item) => item.status === 'active' && item.targetId === key.targetId && item.level === key.level && item.band === key.band).length - 1;

    expect(read.items.find((item) => item.itemId === real.itemId)?.signal).toMatchObject({
      evidences: 4, passes: 1, passRate: 0.25, peers: { items: peerItems, evidences: 5, passes: 4, passRate: 0.8 }, passRateGap: { status: 'flagged' }, requestedOpenings: { count: 0, status: 'below_threshold' }, flagged: true,
    });
    expect(read.items.find((item) => item.itemId === real.itemId)?.signal?.passRateGap.gapPoints).toBeCloseTo(-55, 8);
    expect(read.items.find((item) => item.itemId === second.itemId)?.signal).toMatchObject({ evidences: 4, passes: 4, passRate: 1, peers: { evidences: 5, passes: 1, passRate: 0.2 }, passRateGap: { status: 'flagged' } });
    expect(read.items.find((item) => item.itemId === second.itemId)?.signal?.passRateGap.gapPoints).toBeCloseTo(80, 8);
    // Too few evidences to compare: its size and rate are still shown, and the openings on request that followed its error are what flags it.
    expect(read.items.find((item) => item.itemId === third.itemId)?.signal).toMatchObject({
      evidences: 1, passes: 0, passRate: 0, passRateGap: { status: 'insufficient_evidence' }, requestedOpenings: { count: 2, status: 'flagged' }, flagged: true,
    });
    expect(read.items.find((item) => item.itemId === second.itemId)?.activeEvidenceIds).toHaveLength(4);
    // The three public thresholds only, though the configuration carries another field.
    expect(read.thresholds).toEqual({ calibrated: false, minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 });

    // A signal retires nothing and changes no selection: reading it leaves the items active, the preparations and the history as they were.
    expect(read.items.filter((item) => item.signal?.flagged).every((item) => item.status === 'active' && item.retirement === undefined)).toBe(true);
    expect(await stored()).toBe(before);

    // Another level of the same target is another key: the third item, moved there with four passes more, is no longer the peer of the others. Level 2 holds the
    // items generated for it after the real pass, which nobody answered: they are its peers, with no evidence.
    await database.pool.query('UPDATE exercise_preparations SET level = 2, unlock_ordinal = NULL WHERE project_id = $1 AND item_id = $2', [id, third.itemId]);
    for (let i = 0; i < 4; i += 1) await evaluatedCopy(real, third.itemId, 'pass');
    const moved = await diagnostics(id);
    const levelTwoPeers = moved.items.filter((item) => item.itemId !== third.itemId && item.status === 'active' && item.targetId === key.targetId && item.level === 2 && item.band === key.band).length;
    expect(moved.items.find((item) => item.itemId === real.itemId)?.signal).toMatchObject({ evidences: 4, passes: 1, peers: { items: 1, evidences: 4, passes: 4, passRate: 1 } });
    expect(moved.items.find((item) => item.itemId === third.itemId)?.signal).toMatchObject({ evidences: 5, passes: 4, peers: { items: levelTwoPeers, evidences: 0 }, passRateGap: { status: 'no_peer_evidence' } });

    // Retired, an item is no one's peer: the evidence it keeps is shown on it, no longer in the comparison of the others.
    await client.retireExerciseItem(id, { commandId: newCommandId(), itemId: second.itemId, note: 'Ambigua' });
    const after = await eventually(() => diagnostics(id), (view) => view.items.find((item) => item.itemId === second.itemId)?.status === 'retired', 'The item was not retired.');
    expect(after.items.find((item) => item.itemId === second.itemId)).toMatchObject({ status: 'retired' });
    expect(after.items.find((item) => item.itemId === second.itemId)?.activeEvidenceIds).toHaveLength(4);
    expect(after.items.find((item) => item.itemId === second.itemId)?.signal).toBeUndefined();
    expect(after.items.find((item) => item.itemId === real.itemId)?.signal).toMatchObject({ evidences: 4, passes: 1, peers: { evidences: 0, passes: 0, passRate: null }, passRateGap: { status: 'no_peer_evidence' }, flagged: false });
  }, 900_000);

  describe('on one evaluated pass the next two tests only add rows to', () => {
    let shared: { id: string; exerciseId: string; itemId: string };
    beforeAll(async () => {
      shared = await evaluatedPass('Chiarimenti e target da rivedere');
    }, 400_000);

    it('shows the questions asked about an item with their count and texts, and only in the owner\'s tester view', async () => {
      const { id, exerciseId, itemId } = shared;
      const asked = ['Che cosa intende per «conserva»?', 'La seconda opzione parla di una tabella: quale?'];
      for (const [index, question] of asked.entries()) {
        await database.pool.query(`INSERT INTO exercise_clarifications (id, exercise_id, account_id, project_id, round, question, status, explanation, asked_at, explained_at)
          SELECT $1, $2, account_id, project_id, $3::int, $4, 'explained', 'Spiegazione.', now() + $3::int * interval '1 second', now() + $3::int * interval '1 second' FROM exercise_administrations WHERE id = $2`, [crypto.randomUUID(), exerciseId, index + 1, question]);
      }
      const read = await diagnostics(id);
      const item = read.items.find((entry) => entry.itemId === itemId)!;
      expect(item.clarifications.count).toBe(2);
      expect(item.clarifications.entries.map((entry) => entry.question)).toEqual(asked);
      expect(read.items.filter((entry) => entry.itemId !== itemId).every((entry) => entry.clarifications.count === 0)).toBe(true);

      // Not without the tester view, and not for another account's project.
      await client.setTesterView({ active: false });
      try {
        await expect(client.getTesterPoolDiagnostics(id)).rejects.toMatchObject({ status: 403 });
      } finally {
        await client.setTesterView({ active: true });
      }
      expect((await client.getTesterPoolDiagnostics(id)).items.length).toBeGreaterThan(0);
      await expect(client.getTesterPoolDiagnostics(crypto.randomUUID())).rejects.toMatchObject({ status: 404 });
    }, 120_000);

    it('shows a target under review with the reasons of its chain', async () => {
      const { id } = shared;
      const chain = [
        { itemId: 'prima', reason: 'Ambigua', retiredAt: '2026-01-02T03:04:05.000Z' },
        { itemId: 'seconda', reason: null, retiredAt: '2026-01-03T03:04:05.000Z' },
      ];
      await database.pool.query(`INSERT INTO target_reviews (project_id, target_id, target_revision, level, chain, event_id, marked_at) VALUES ($1, 't2', '1', 1, $2::jsonb, $3, '2026-01-03T03:04:05.000Z')`, [id, JSON.stringify(chain), crypto.randomUUID()]);
      expect((await diagnostics(id)).targetReviews).toEqual([{ targetId: 't2', targetRevision: '1', level: 1, threshold: 2, chain, markedAt: '2026-01-03T03:04:05.000Z' }]);
    }, 120_000);
  });

  it('shows a failed replacement with its reason until the explicit retry, which opening the view never starts; a retired item names its replacement and the other way round', async () => {
    const real = await evaluatedPass('Sostituzione non riuscita');
    const { id, itemId } = real;
    reviewerHolds = true;
    try {
      await client.retireExerciseItem(id, { commandId: newCommandId(), itemId, note: 'Distrattori troppo deboli' });
      const failed = await eventually(() => diagnostics(id), (view) => view.failedReplacements.some((entry) => entry.replacesItemId === itemId), 'The replacement did not fail.', 120_000);
      expect(failed.failedReplacements.filter((entry) => entry.replacesItemId === itemId)).toEqual([expect.objectContaining({ status: 'hold', failure: 'Ambiguo.', level: 1, band: 'intermediate', retried: false })]);
      const failure = failed.failedReplacements.find((entry) => entry.replacesItemId === itemId)!;
      expect(failed.items.find((entry) => entry.itemId === itemId)).toMatchObject({ status: 'retired', retirement: { reason: 'manual', note: 'Distrattori troppo deboli' }, activeEvidenceIds: [real.evidenceId] });

      // Opening the view again starts no generation: there is no automatic retry. The count is taken once no preparation of this
      // environment is still running (the projects of the other tests prepare in background too).
      reviewerHolds = false;
      await eventually(async () => (await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM exercise_preparations WHERE status = 'pending'")).rows[0]!.n, (n) => n === 0, 'Preparations still running.');
      const calls = generatorCalls;
      await diagnostics(id);
      await diagnostics(id);
      await delay(3_000);
      expect(generatorCalls).toBe(calls);
      expect((await diagnostics(id)).failedReplacements.find((entry) => entry.workId === failure.workId)?.retried).toBe(false);

      await client.retryItemReplacement(id, { commandId: newCommandId(), workId: failure.workId });
      const retried = await eventually(() => diagnostics(id), (view) => view.items.some((entry) => entry.replacesItemId === itemId), 'The retry produced no item.', 120_000);
      const replacement = retried.items.find((entry) => entry.replacesItemId === itemId)!;
      expect(retried.items.find((entry) => entry.itemId === itemId)?.replacedByItemId).toBe(replacement.itemId);
      expect(retried.failedReplacements.find((entry) => entry.workId === failure.workId)?.retried).toBe(true);
      expect(retried.failedReplacements.filter((entry) => !entry.retried)).toEqual([]);
    } finally { reviewerHolds = false; }
  }, 900_000);

  it('counts an opening on request for the items of the errors that preceded it, though the grant cites a first attempt that was a pass', async () => {
    const first = await evaluatedPass('Aperture dopo un errore');
    const { id } = first;
    // A second administration of the same target, one level up after the pass (the code chooses it), answered wrongly on another item of the pool: the learner then asks to open the node that depends on it.
    await eventually(
      async () => (await database.pool.query<{ n: number }>("SELECT count(*)::int AS n FROM tutor_turns WHERE project_id = $1 AND status IN ('accepted', 'running')", [id])).rows[0]!.n,
      (open) => open === 0, 'The tutor turn did not finish.');
    await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' });
    const second = await eventually(() => client.getProject(id), (snapshot) => (snapshot.exercises ?? []).some((entry) => entry.exerciseId !== first.exerciseId), 'The second exercise was not administered.', 120_000);
    const secondId = second.exercises!.find((entry) => entry.exerciseId !== first.exerciseId)!.exerciseId;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId: secondId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'INNER JOIN' }] } } });
    await eventually(() => client.getExercise(id, secondId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId: secondId, choice: 'easy' });
    const evaluated = await eventually(() => client.getExercise(id, secondId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
    expect(evaluated.evidence.outcome).toBe('fail');
    const failedItemId = evaluated.item!.itemId;
    expect(failedItemId).not.toBe(first.itemId);

    const before = await client.getProject(id);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: before.focus.activationVersion, nodeId: 'subquery', access: 'learner_request' });
    const grants = await eventually(
      async () => (await database.pool.query<{ fact: { reason: string; support: { attemptedEvidenceIds: string[] } } }>("SELECT fact FROM learning_concessions WHERE project_id = $1 AND fact_type = 'RelaxedUnlock'", [id])).rows,
      (rows) => rows.length > 0, 'The opening was not recorded.');
    // The producer's premise: the grant cites the first valid attempt of the target, the pass, and not the error.
    expect(grants.map((row) => row.fact.reason)).toEqual(['learner_request']);
    expect(grants[0]!.fact.support.attemptedEvidenceIds).toEqual([first.evidenceId]);

    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/tester/pool-diagnostics`);
    expect(response.status).toBe(200);
    const read = await response.json() as { thresholds: object; items: { itemId: string; signal?: { requestedOpenings: { count: number; status: string } } }[] };
    // The raw answer carries the three public thresholds only, though the configuration carries another field.
    expect(read.thresholds).toEqual({ calibrated: false, minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 });
    expect(read.items.find((item) => item.itemId === failedItemId)?.signal?.requestedOpenings).toEqual({ count: 1, status: 'below_threshold' });
    // The item that was passed is not the one the learner failed: the opening followed no error on it.
    expect(read.items.find((item) => item.itemId === first.itemId)?.signal?.requestedOpenings).toEqual({ count: 0, status: 'below_threshold' });
  }, 600_000);
});

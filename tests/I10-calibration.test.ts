// I10: the Elo comparison of the tester (`GET /api/projects/:id/tester/elo-calibration`): `buckets[]` with probability range, level,
// policyVersion, Reviewer configuration, mean prediction, observed pass rate, sampleSize and a `sufficient` flag, plus `excluded` counts for
// invalid evidence, missing updates and unmeasurable cases. Who reads it, the original prediction, what stays out of the sample, levels, policy
// versions and Reviewer configurations never pooled, evaluation failures, replays of a skipped update and contested evidence of every kind.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

type EloView = {
  targets: { targetId: string; level: number; rating: number; observations: number; status: string }[];
  administrations: { exerciseId: string; originalPrediction: number; predictionUsedForUpdate?: number | null; ratingBefore?: number; ratingAfter?: number; delta?: number; state: string; reason?: string; recalculationId?: string }[];
};
type Calibration = {
  buckets: { range: [number, number]; level: number; domain?: string; policyVersion: string; prediction: number | null; observedRate: number | null; sampleSize: number; sufficient: boolean }[];
  excluded: { invalid: number; missingUpdate: number; unmeasurable: number };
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
  const key = crypto.randomUUID();
  tutorScripts.set(key, [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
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

describe('I10 Elo comparison: original predictions, exclusions, configurations', () => {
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
          const next = [...tutorScripts].find(([key]) => body.includes(key))?.[1].shift() ?? { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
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
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i10b@example.test', password: 'a-long-i10b-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    const self = (await client.listAccounts()).find((account) => account.email === 'i10b@example.test')!;
    await client.updateAccount(self.accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  function contest(id: string, body: object) {
    return authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/commands/contest_evaluation`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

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

  async function login(email: string, password: string): Promise<string> {
    const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password }) });
    expect(response.status).toBe(200);
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  }
  const url = (id: string) => `${environment.baseUrl}/api/projects/${id}/tester/elo-calibration`;

  async function eloOf(id: string): Promise<EloView> {
    const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/tester/elo`);
    expect(response.status).toBe(200);
    return await response.json() as EloView;
  }
  async function calibrationOf(id: string): Promise<Calibration> {
    const response = await authenticatedFetch(url(id));
    expect(response.status).toBe(200);
    return await response.json() as Calibration;
  }
  const total = (calibration: Calibration) => calibration.buckets.reduce((sum, bucket) => sum + bucket.sampleSize, 0);

  /**
   * Another administration of the same project built from the evaluated one (the harness serves a single item): the same facts under another prediction id,
   * with the changes a case asks for. Its update is the one of the original, so it counts exactly as that one would.
   */
  const seeded: { administrations: string[]; projects: string[] } = { administrations: [], projects: [] };
  // What a test seeded is taken out when it ends: the next project is prepared by the same worker, on a database that holds only real facts.
  afterEach(async () => {
    await database.pool.query('DELETE FROM elo_recalculations WHERE project_id = ANY($1::uuid[])', [seeded.projects]);
    await database.pool.query('DELETE FROM exercise_administrations WHERE id = ANY($1::uuid[])', [seeded.administrations]);
    seeded.administrations = [];
    seeded.projects = [];
  });
  async function sibling(exerciseId: string, changes: { level?: number; policyVersion?: string; update?: object }): Promise<string> {
    const copy = crypto.randomUUID();
    const connection = await database.pool.connect();
    try {
      await connection.query('CREATE TEMP TABLE sibling AS SELECT * FROM exercise_administrations WHERE id = $1', [exerciseId]);
      await connection.query(
        `UPDATE sibling SET id = $1::uuid,
           elo_prediction = jsonb_set(jsonb_set(elo_prediction, '{predictionId}', to_jsonb($1::text)), '{policyVersion}', to_jsonb(COALESCE($3::text, elo_prediction->>'policyVersion'))),
           item = CASE WHEN $2::int IS NULL THEN item ELSE jsonb_set(item, '{level}', to_jsonb($2::int)) END,
           elo_update = COALESCE(elo_update || $4::jsonb, elo_update)`,
        [copy, changes.level ?? null, changes.policyVersion ?? null, JSON.stringify(changes.update ?? {})]);
      await connection.query('INSERT INTO exercise_administrations SELECT * FROM sibling');
      await connection.query('DROP TABLE sibling');
    } finally {
      connection.release();
    }
    seeded.administrations.push(copy);
    return copy;
  }

  /** The evidence of an administration copied to another, as the evaluation of that one would have written it, under another Reviewer configuration. */
  async function evidenceFor(original: string, copy: string, changes: { reviewerVersion?: string | null } = {}): Promise<string> {
    const id = crypto.randomUUID();
    const connection = await database.pool.connect();
    try {
      await connection.query('CREATE TEMP TABLE sibling_evidence AS SELECT * FROM exercise_evidences WHERE exercise_id = $1', [original]);
      await connection.query('UPDATE sibling_evidence SET id = $1::uuid, exercise_id = $2::uuid, reviewer_version = $3', [id, copy, changes.reviewerVersion ?? null]);
      await connection.query('INSERT INTO exercise_evidences SELECT * FROM sibling_evidence');
      await connection.query('DROP TABLE sibling_evidence');
    } finally {
      connection.release();
    }
    return id;
  }

  /** The recalculation E16 writes for a scope: every evidence of it listed, each with the update the replay made of it. */
  async function recalculated(projectId: string, updates: object[]): Promise<void> {
    const top = (await database.pool.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id = $1', [projectId])).rows[0]!.seq;
    const recalculationId = crypto.randomUUID();
    await database.pool.query(
      `INSERT INTO elo_recalculations (id, project_id, caused_by_evidence_id, event_id, seq, reason, target_id, target_revision, level, state, updates, recalculated_at)
       VALUES ($1, $2, (SELECT id FROM exercise_evidences WHERE project_id = $2 LIMIT 1), $3, $4, 'evidence_excluded', 't1', '1', 1, '{}'::jsonb, $5::jsonb, now())`,
      [recalculationId, projectId, crypto.randomUUID(), top + 1, JSON.stringify(updates.map((update) => ({ ...update, recalculationId })))]);
  }

  describe('on one administered exercise still waiting for its answer, which the next two tests only read', () => {
    let waiting: { id: string };
    beforeAll(async () => {
      waiting = await administered('Confronto riservato');
    }, 400_000);

    it('is read only by the owner with the view enabled and on: 401 without a session, 403 for an account without the view or with it off, 404 for another account\'s project', async () => {
      const { id } = waiting;
      expect((await authenticatedFetch(url(id))).status).toBe(200);
      expect((await fetch(url(id))).status).toBe(401);
      const other = await client.createAccount({ email: 'i10-other@example.test', password: 'a-long-i10-other-password', birthYear: 1993 });
      const otherCookie = await login(other.email, 'a-long-i10-other-password');
      const asOther = (target: string) => fetch(url(target), { headers: { cookie: otherCookie } });
      expect((await asOther(id)).status).toBe(403);
      await client.updateAccount(other.accountId, { testerViewEnabled: true });
      expect((await asOther(id)).status).toBe(403);
      const otherClient = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => { const headers = new Headers(init.headers); headers.set('cookie', otherCookie); return fetch(input, { ...init, headers }); } });
      await otherClient.setTesterView({ active: true });
      const foreign = await asOther(id);
      expect(foreign.status).toBe(404);
      expect(await foreign.text()).not.toMatch(/prediction|observedRate|policyVersion/i);
    }, 120_000);

    it('declares an empty sample as such: an administration still waiting for its answer is no case, and the SDK read validates the shape', async () => {
      const view = await client.getTesterEloCalibration(waiting.id);
      expect(view).toMatchObject({ buckets: [], groups: [], excluded: { invalid: 0, missingUpdate: 0, unmeasurable: 0 }, mixedPolicyVersions: false });
      expect(view.minSample).toBeGreaterThan(1);
    }, 120_000);
  });

  it('uses the prediction saved before the answer: not the one the update used, nor a recalculated one, and five recalculations are still one trial', async () => {
    const { id, exerciseId } = await evaluatedPass('Previsione originale');
    // Before anything else changes: the prediction saved before the answer is in its probability range, with sample size, and one case is insufficient.
    const saved = (await eloOf(id)).administrations.find((entry) => entry.exerciseId === exerciseId)!.originalPrediction;
    const calibration = await calibrationOf(id);
    const bucket = calibration.buckets.find((entry) => entry.sampleSize > 0)!;
    expect(total(calibration)).toBe(1);
    expect(saved).toBeGreaterThanOrEqual(bucket.range[0]);
    expect(saved).toBeLessThanOrEqual(bucket.range[1]);
    expect(bucket).toMatchObject({ level: 1, observedRate: 1, sampleSize: 1, sufficient: false });
    expect(bucket.prediction).toBeCloseTo(saved, 6);
    expect(bucket.policyVersion).toBeTruthy();

    const facts = (await database.pool.query<{ evidence_id: string; elo_update: { state: object; prediction: { predictedValue: number } }; saved: number }>(
      `SELECT e.id AS evidence_id, a.elo_update, (a.elo_prediction->>'predictedValue')::float AS saved FROM exercise_administrations a JOIN exercise_evidences e ON e.exercise_id = a.id WHERE a.id = $1`, [exerciseId])).rows[0]!;
    // The update claims another prediction was used; recalculations list the evidence again under other figures and other predictions.
    await database.pool.query(`UPDATE exercise_administrations SET elo_update = elo_update || $2::jsonb WHERE id = $1`,
      [exerciseId, JSON.stringify({ predictionUsedForUpdate: { sourcePredictionId: 'other', predictedAt: '2026-01-01T00:00:00.000Z', predictionKind: 'pass_probability', predictedValue: 0.99, guessingProbability: 0.25, learnerRatingAtPrediction: 1000, itemDifficultyAtPrediction: 1000 } })]);
    seeded.projects.push(id);
    const top = (await database.pool.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id = $1', [id])).rows[0]!.seq;
    for (let index = 1; index <= 5; index += 1) {
      const recalculationId = crypto.randomUUID();
      const update = { ...facts.elo_update, updateStatus: 'recalculated', reason: 'evidence_excluded', recalculationId, observedScore: 0, prediction: { ...facts.elo_update.prediction, predictedValue: 0.01 } };
      await database.pool.query(
        `INSERT INTO elo_recalculations (id, project_id, caused_by_evidence_id, event_id, seq, reason, target_id, target_revision, level, state, updates, recalculated_at)
         VALUES ($1, $2, $3, $4, $5, 'evidence_excluded', 't1', '1', 1, $6, $7, now())`,
        [recalculationId, id, facts.evidence_id, crypto.randomUUID(), top + index, JSON.stringify(facts.elo_update.state), JSON.stringify([update])]);
    }
    const view = await client.getTesterEloCalibration(id);
    const counted = view.buckets.filter((entry) => entry.sampleSize > 0);
    expect(counted.reduce((sum, entry) => sum + entry.sampleSize, 0)).toBe(1);
    expect(counted[0]!.prediction).toBeCloseTo(facts.saved, 9);
    expect(view.groups[0]).toMatchObject({ measured: 1 });
  }, 400_000);

  it('a contested evidence leaves the observed sample as invalid, a recalculation adds no trial, and the read is tester-only', async () => {
    const { id, exerciseId } = await evaluatedPass('Calibrazione e contestazione');
    expect(total(await calibrationOf(id))).toBe(1);
    expect((await contest(id, { commandId: newCommandId(), exerciseId })).status).toBeLessThan(300);
    const after = await eventually(() => calibrationOf(id), (calibration) => calibration.excluded.invalid === 1, 'The contested evidence is not counted as invalid.');
    // Not a failure and not a second trial: the observed sample loses it.
    expect(total(after)).toBe(0);
    expect(after.buckets.every((bucket) => bucket.sampleSize === 0 || bucket.observedRate !== 0)).toBe(true);

    await client.setTesterView({ active: false });
    try {
      expect([403, 404]).toContain((await authenticatedFetch(url(id))).status);
    } finally {
      await client.setTesterView({ active: true });
    }
  }, 400_000);

  it('keeps invalid evidence, missing updates and unmeasurable cases out of the sample and apart from failures', async () => {
    const { id, exerciseId } = await evaluatedPass('Esclusi distinti');
    await sibling(exerciseId, { update: { updateStatus: 'skipped', reason: 'technical_failure', observedScore: null } });
    await sibling(exerciseId, { update: { updateStatus: 'skipped', reason: 'duplicate', observedScore: null } });
    await sibling(exerciseId, { update: { updateStatus: 'skipped', reason: 'contested', observedScore: null } });
    await sibling(exerciseId, { update: { observedScore: 0 } });
    const view = await client.getTesterEloCalibration(id);
    expect(view.excluded).toEqual({ invalid: 1, missingUpdate: 1, unmeasurable: 1 });
    expect(view.groups).toHaveLength(1);
    // Two measured cases: the pass and the real failure; the three excluded ones are in no range.
    expect(view.groups[0]).toMatchObject({ measured: 2, excluded: { invalid: 1, missingUpdate: 1, unmeasurable: 1 } });
    const counted = view.buckets.filter((bucket) => bucket.sampleSize > 0);
    expect(counted.reduce((sum, bucket) => sum + bucket.sampleSize, 0)).toBe(2);
    expect(counted.every((bucket) => bucket.sufficient === false && bucket.status === 'insufficient')).toBe(true);
  }, 400_000);

  it('never pools levels or policy versions: each has its own ranges and the mix is flagged', async () => {
    const { id, exerciseId } = await evaluatedPass('Configurazioni');
    expect((await client.getTesterEloCalibration(id)).mixedPolicyVersions).toBe(false);
    await sibling(exerciseId, { level: 2 });
    await sibling(exerciseId, { policyVersion: 'elo-v0' });
    const view = await client.getTesterEloCalibration(id);
    expect(view.groups.map((group) => [group.level, group.policyVersion, group.measured])).toEqual(expect.arrayContaining([[1, 'elo-v1', 1], [2, 'elo-v1', 1], [1, 'elo-v0', 1]]));
    expect(view.groups).toHaveLength(3);
    expect(view.mixedPolicyVersions).toBe(true);
    // Five ranges per group, each keeping its group's identity.
    expect(view.buckets).toHaveLength(15);
    for (const group of view.groups) expect(view.buckets.filter((bucket) => bucket.level === group.level && bucket.policyVersion === group.policyVersion)).toHaveLength(5);
  }, 400_000);

  it('does not pool two Reviewer configurations: each evaluated case is in the group of the configuration that judged it, and the mix is declared', async () => {
    const { id, exerciseId } = await evaluatedPass('Due Reviewer');
    expect((await client.getTesterEloCalibration(id)).mixedReviewerVersions).toBe(false);
    for (const reviewerVersion of ['reviewer-v1/aaaaaaaaaaaa', 'reviewer-v1/bbbbbbbbbbbb']) {
      await evidenceFor(exerciseId, await sibling(exerciseId, {}), { reviewerVersion });
    }
    const view = await client.getTesterEloCalibration(id);
    expect(view.groups.map((group) => [group.reviewerVersion, group.measured])).toEqual(expect.arrayContaining([[null, 1], ['reviewer-v1/aaaaaaaaaaaa', 1], ['reviewer-v1/bbbbbbbbbbbb', 1]]));
    expect(view.groups).toHaveLength(3);
    expect(view.mixedReviewerVersions).toBe(true);
    expect(view.buckets).toHaveLength(15);
    for (const group of view.groups) expect(view.buckets.filter((bucket) => bucket.reviewerVersion === group.reviewerVersion)).toHaveLength(5);
  }, 400_000);

  it('counts an evaluation that ended in error among the unmeasurable cases, and one that is only running as no case', async () => {
    const { id, exerciseId } = await evaluatedPass('Guasto di valutazione');
    // What failEvaluation writes: the cycle ends in `error`, with no evidence and no update.
    const failed = await sibling(exerciseId, {});
    await database.pool.query("UPDATE exercise_administrations SET evaluation_status = 'error', failure_reason = 'provider_unavailable', elo_update = NULL WHERE id = $1", [failed]);
    const running = await sibling(exerciseId, {});
    await database.pool.query("UPDATE exercise_administrations SET evaluation_status = 'pending', elo_update = NULL WHERE id = $1", [running]);
    const view = await client.getTesterEloCalibration(id);
    expect(view.excluded).toEqual({ invalid: 0, missingUpdate: 0, unmeasurable: 1 });
    expect(view.groups[0]).toMatchObject({ measured: 1, excluded: { unmeasurable: 1 } });
    // The retry succeeds: the cycle is no longer in error, and the failure is not counted again.
    await database.pool.query("UPDATE exercise_administrations SET evaluation_status = 'pending' WHERE id = $1", [failed]);
    expect((await client.getTesterEloCalibration(id)).excluded.unmeasurable).toBe(0);
  }, 400_000);

  it('does not read as a measured trial an update that was skipped for a revision that changed, when a replay of the scope applies it', async () => {
    const { id, exerciseId } = await evaluatedPass('Revisione cambiata');
    const facts = (await database.pool.query<{ evidence_id: string; elo_update: object }>(
      'SELECT e.id AS evidence_id, a.elo_update FROM exercise_administrations a JOIN exercise_evidences e ON e.exercise_id = a.id WHERE a.id = $1', [exerciseId])).rows[0]!;
    // B was shown on revision 1 and evaluated after the patch: its update was skipped as `revision_mismatch`; contesting A replays the scope on revision 1.
    const later = await sibling(exerciseId, { update: { updateStatus: 'skipped', reason: 'revision_mismatch', observedScore: null } });
    const laterEvidence = await evidenceFor(exerciseId, later);
    seeded.projects.push(id);
    await recalculated(id, [
      { ...facts.elo_update, evidenceId: facts.evidence_id, updateStatus: 'recalculated', reason: 'evidence_excluded', observedScore: 1 },
      { ...facts.elo_update, evidenceId: laterEvidence, updateStatus: 'recalculated', reason: 'evidence_excluded', observedScore: 1 },
    ]);
    const view = await client.getTesterEloCalibration(id);
    expect(view.excluded).toEqual({ invalid: 0, missingUpdate: 1, unmeasurable: 0 });
    expect(view.groups[0]).toMatchObject({ measured: 1 });
    expect(view.buckets.reduce((sum, bucket) => sum + bucket.sampleSize, 0)).toBe(1);
  }, 400_000);

  it('classifies a contested evidence as invalid, also when the update was skipped for another reason: an off-topic answer that is then contested', async () => {
    const { id, exerciseId } = await evaluatedPass('Fuori tema contestato');
    const offTopic = await sibling(exerciseId, { update: { updateStatus: 'skipped', reason: 'off_topic', observedScore: null } });
    const evidenceId = await evidenceFor(exerciseId, offTopic);
    expect((await client.getTesterEloCalibration(id)).excluded).toEqual({ invalid: 0, missingUpdate: 0, unmeasurable: 1 });
    const top = (await database.pool.query<{ seq: number }>('SELECT max(seq)::int AS seq FROM project_events WHERE project_id = $1', [id])).rows[0]!.seq;
    await database.pool.query(
      `INSERT INTO evidence_contestations (event_id, project_id, evidence_id, exercise_id, seq, reason, cause_note, case_record, contested_at)
       VALUES ($1, $2, $3, $4, $5, NULL, NULL, '{}'::jsonb, now())`, [crypto.randomUUID(), id, evidenceId, offTopic, top + 2]);
    // The replay keeps the first reason it finds: the answer is off topic.
    const facts = (await database.pool.query<{ elo_update: object }>('SELECT elo_update FROM exercise_administrations WHERE id = $1', [offTopic])).rows[0]!;
    seeded.projects.push(id);
    await recalculated(id, [{ ...facts.elo_update, evidenceId, updateStatus: 'skipped', reason: 'off_topic', observedScore: null }]);
    const view = await client.getTesterEloCalibration(id);
    expect(view.excluded).toEqual({ invalid: 1, missingUpdate: 0, unmeasurable: 0 });
    expect(view.groups[0]).toMatchObject({ measured: 1 });
  }, 400_000);
});

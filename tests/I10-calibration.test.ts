// I10 API tests of the Elo comparison beyond the acceptance: who reads it, the original prediction, what stays out of the sample, incompatible configurations.
// Harness copied from tests/I10-acceptance.test.ts.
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

  async function evaluatedPass(topic: string) {
    const administeredExercise = await administered(topic);
    const { id, exerciseId } = administeredExercise;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
    return administeredExercise;
  }

  async function login(email: string, password: string): Promise<string> {
    const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password }) });
    expect(response.status).toBe(200);
    return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
  }
  const url = (id: string) => `${environment.baseUrl}/api/projects/${id}/tester/elo-calibration`;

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

  it('is read only by the owner with the view enabled and on: 401 without a session, 403 for an account without the view or with it off, 404 for another account\'s project', async () => {
    const { id } = await administered('Confronto riservato');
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
  }, 400_000);

  it('declares an empty sample as such: an administration still waiting for its answer is no case, and the SDK read validates the shape', async () => {
    const { id } = await administered('Campione vuoto');
    const view = await client.getTesterEloCalibration(id);
    expect(view).toMatchObject({ buckets: [], groups: [], excluded: { invalid: 0, missingUpdate: 0, unmeasurable: 0 }, mixedPolicyVersions: false });
    expect(view.minSample).toBeGreaterThan(1);
  }, 400_000);

  it('uses the prediction saved before the answer: not the one the update used, nor a recalculated one, and five recalculations are still one trial', async () => {
    const { id, exerciseId } = await evaluatedPass('Previsione originale');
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
    const counted = view.buckets.filter((bucket) => bucket.sampleSize > 0);
    expect(counted.reduce((sum, bucket) => sum + bucket.sampleSize, 0)).toBe(1);
    expect(counted[0]!.prediction).toBeCloseTo(facts.saved, 9);
    expect(view.groups[0]).toMatchObject({ measured: 1 });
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
});

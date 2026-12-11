// TAUGHT: a study exercise starts only on a covered target, from every origin (side panel, the Tutor's action). Covered: a delivered
// Tutor entry declares it (`targetIds`), a valid pass of a study exercise or test-out, or a pretest that verified its concept
// (`verified_l2`); a pretest answer alone is not. The learner's claim to know it already opens the gate: the panel's «Lo so già», or the
// learner's own words the Tutor quotes. Pretest and test-out are not gated. Every exercise of the active study session has one return turn
// of the Tutor after its outcome, whatever started it; an old side-panel outcome (from before every exercise had one) gets none on resume.
// Seam: public API with real Postgres, web and worker, a controlled HTTP provider; coverage read from the facts (`coverage: 'recorded'`).
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administerExercise, createDatabase, readCoveredTargetIds, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let server: Server;
let client: MentatClient;
let cookie = '';
const performanceId = crypto.randomUUID();

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

/** Every item is closed: LEFT JOIN (`o1`) is the correct option. */
function itemFor(target: string, level: number, itemId: string): object {
  return { knowledgeTarget: target, targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft', itemId,
    memoryMeasurement: 'none', level, type: 'multiple_choice', prompt: `Quale join conserva le righe senza corrispondenza a sinistra? (livello ${level})`,
    options: [{ id: 'o1', text: 'LEFT JOIN', correct: true }, { id: 'o2', text: 'INNER JOIN', correct: false }, { id: 'o3', text: 'CROSS JOIN', correct: false }] };
}

const tutorScript: { name: string; args: object }[] = [];
const tutorRequests: string[] = [];
let tutorGate: PromiseWithResolvers<void> | undefined;
const explainAction = (message: string, targetIds?: string[]) => ({ name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message }, ...(targetIds ? { targetIds } : {}) } });
const exerciseAction = (target: string, extra: object = {}) => ({ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: target, intent: 'Verificare', presentation: { message: `Una prova su ${target}.` }, ...extra } });

async function eventually<T>(read: () => Promise<T>, ready: (value: T) => boolean, message: string, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (ready(last)) return last;
    await delay(100);
  }
  throw new Error(`${message} Last value: ${JSON.stringify(last)}`);
}

function userText(input: { messages: { role: string; content: string | { text?: string }[] }[] }): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')!.content;
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

describe('TAUGHT: covered targets, the gate of study exercises, the return turn after every outcome', () => {
  beforeAll(async () => {
    server = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
      request.on('end', async () => {
        const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
        let name = input.tools[0]!.function.name;
        const text = userText(input);
        let output: unknown;
        if (name === 'propose_roadmap') output = {
          version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', estimatedMinutes: 30, prerequisiteIds: [] }],
          targets: [
            { id: 't1', conceptId: 'joins', revision: '1', statement: 'Spiegare una LEFT JOIN', requiredLevel: 2 },
            { id: 't2', conceptId: 'joins', revision: '1', statement: 'Spiegare una INNER JOIN', requiredLevel: 2 },
            { id: 's1', conceptId: 'subquery', revision: '1', statement: 'Scrivere una subquery', requiredLevel: 2 },
          ],
          performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins', 'subquery'] }],
        };
        else if (input.model === 'tutor') {
          tutorRequests.push(body);
          const next = tutorScript.shift() ?? explainAction('Commento del Tutor.');
          name = next.name;
          output = next.args;
        } else if (name === 'submit_exercise_draft') {
          const requested = JSON.parse(text) as { itemId: string; level: number; targetId: string };
          output = { item: itemFor(requested.targetId, requested.level, requested.itemId) };
        } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(text) as { draft: object }).draft };
        if (input.model === 'tutor' && tutorGate) await tutorGate.promise;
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
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, coverage: 'recorded' });
    database = createDatabase(environment.databaseUrl, 2);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'taught@example.test', password: 'a-long-taught-password', birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor']] as const) {
      await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    tutorGate?.resolve();
    await database?.pool.end();
    await environment?.close();
    if (server) { const closed = once(server, 'close'); server.close(); await closed; }
  }, 60_000);

  /** A project with the approved roadmap, its background pool settled, and a study session on «joins» whose Tutor said its first words. */
  async function study(topic: string, opening = explainAction('Benvenuto.')): Promise<{ id: string; sessionId: string; activationVersion: number }> {
    tutorGate?.resolve();
    tutorGate = undefined;
    tutorScript.length = 0;
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const id = project.projectId;
    await eventually(() => client.getProject(id), (snapshot) => snapshot.status === 'ready', 'Project missing.');
    await client.confirmPerformances(id, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(id, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    const proposed = await eventually(() => client.getProject(id), (snapshot) => snapshot.roadmap?.status === 'proposed', 'Roadmap missing.');
    await client.approveRoadmap(id, { commandId: newCommandId(), expectedVersion: proposed.roadmap!.version });
    await eventually(() => client.getProject(id), (snapshot) => !!snapshot.exercisePreparations?.length && snapshot.exercisePreparations.every((entry) => entry.status !== 'pending'), 'Background pool did not settle.', 90_000);
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    const focus = (await client.getProject(id)).focus;
    const before = tutorRequests.length;
    tutorScript.push(opening);
    await client.startTutor(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle', 'Opening turn did not close.');
    return { id, sessionId: focus.activeSessionId!, activationVersion: focus.activationVersion };
  }

  const refusal = (conflictType: string) => ({ status: 409, details: { conflictType } });
  const accountOf = async (id: string) => (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [id])).rows[0]!.account_id;
  const now = () => environment.clock.now();
  const returnTurns = async (exerciseId: string) => (await database.pool.query<{ status: string }>("SELECT status FROM tutor_turns WHERE trigger_key LIKE 'outcome:' || $1 || '%'", [exerciseId])).rows;

  /** An evaluated answer of an assessment run (pretest or test-out), as the evaluation records it. */
  async function seedRunEvidence(id: string, runId: string, targetId: string, outcome: 'pass' | 'fail', testOut = false): Promise<void> {
    const accountId = await accountOf(id);
    const exerciseId = randomUUID();
    const workId = randomUUID();
    const evaluationRunId = randomUUID();
    const at = now();
    const item = { ...itemFor(targetId, 2, `seeded-${exerciseId}`), status: 'validated' };
    await database.pool.query(
      `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, session_id, target_statement, evaluation_status, answer,
         answered_at, answer_event_id, difficulty_status, perceived_difficulty, difficulty_reported_at, assessment_run_id, test_out)
       VALUES ($1, $2, $3, $4::jsonb, $5, '1', $6, NULL, 'Obiettivo', 'evaluated', $7::jsonb, $6, $8, 'recorded', 'easy', $6, $9, $10)`,
      [exerciseId, accountId, id, JSON.stringify(item), targetId, at, JSON.stringify({ kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: [outcome === 'pass' ? 'o1' : 'o2'] } }), randomUUID(), runId, testOut]);
    await database.pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at) VALUES ($1, $2, $1, $3, 'evaluate_exercise', 'completed', 1, $4, $4)`,
      [workId, accountId, id, at]);
    await database.pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`, [evaluationRunId, exerciseId, workId, at]);
    await database.pool.query(
      `INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at,
         engine_version, policy_version, created_at, recall_outcome, fsrs_rating, recall_rule_version, scheduler_policy_version)
       SELECT $1, $2, $3, $4, p.id, $5, '1', $6, '[]'::jsonb, '{}'::jsonb, $7, 'seeded', 'seeded', $7, 'not_measured', NULL, m.recall_rule_version, m.version
       FROM projects p JOIN memory_policies m ON m.version = p.memory_policy_version WHERE p.id = $8`,
      [randomUUID(), exerciseId, evaluationRunId, accountId, targetId, outcome, at, id]);
  }

  async function pretestRun(id: string, answers: readonly [string, 'pass' | 'fail'][]): Promise<string> {
    const runId = randomUUID();
    await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at) VALUES ($1, $2, 'pretest', 'running', $3)", [runId, id, now()]);
    for (const [targetId, outcome] of answers) await seedRunEvidence(id, runId, targetId, outcome);
    await database.pool.query("UPDATE assessment_runs SET status = 'concluded', concluded_at = $2, conclusion_reason = 'exhausted' WHERE id = $1", [runId, now()]);
    return runId;
  }

  it('refuses a study exercise on a target nothing covered, from the side panel and from the Tutor; the Tutor’s declared explanation covers it', async () => {
    const { id } = await study('Prima la spiegazione');
    expect((await client.getProject(id)).coveredTargets).toEqual([]);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));

    // The Tutor asks an exercise on t1 first: refused, it explains t1 instead and declares it.
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('t1'), explainAction('Una LEFT JOIN conserva le righe di sinistra.', ['t1']));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: (await client.getProject(id)).focus.activeSessionId!, expectedActivationVersion: (await client.getProject(id)).focus.activationVersion, text: 'Vorrei fare un esercizio.' });
    const settled = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('conserva le righe di sinistra') && view.conversation?.status === 'idle', 'Tutor did not explain.');
    expect(tutorRequests.length - before).toBe(2);
    expect(settled.exercises ?? []).toHaveLength(0);
    expect(JSON.stringify(settled.conversation)).not.toContain('Una prova su t1.');
    // Only the declared target is covered: t2 of the same node is not.
    expect(settled.coveredTargets).toEqual(['t1']);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't2' })).rejects.toMatchObject(refusal('target_not_covered'));
    expect(await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' })).toBeTruthy();
  }, 240_000);

  it('refuses an explanation that declares a target of another node, and covers nothing with it', async () => {
    const { id, sessionId, activationVersion } = await study('Target di un altro nodo');
    const before = tutorRequests.length;
    tutorScript.push(explainAction('Le subquery.', ['s1']), explainAction('Le join.', []));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Spiegami.' });
    const settled = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Le join.') && view.conversation?.status === 'idle', 'Tutor did not settle.');
    expect(tutorRequests.length - before).toBe(2);
    expect(JSON.stringify(settled.conversation)).not.toContain('Le subquery.');
    expect(settled.coveredTargets).toEqual([]);
  }, 240_000);

  it('lets the learner’s claim open the gate: the side panel’s «Lo so già», or the learner’s own words the Tutor quotes, never invented ones', async () => {
    const { id, sessionId, activationVersion } = await study('Lo so già');
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('t2', { alreadyKnown: { quote: 'conosco benissimo le join' } }), exerciseAction('t2', { alreadyKnown: { quote: 'la INNER JOIN la so già' } }));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Guarda, la INNER JOIN la so già: fammi provare.' });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'The quoted claim did not start the exercise.');
    expect(tutorRequests.length - before).toBe(2);
    const served = await database.pool.query<{ target_id: string }>('SELECT target_id FROM exercise_administrations WHERE id = $1', [administered.exercises![0]!.exerciseId]);
    expect(served.rows[0]!.target_id).toBe('t2');

    const panel = await study('Lo so già dal pannello');
    await expect(client.administerExercise(panel.id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));
    expect(await administeredExerciseId(client, panel.id, { commandId: newCommandId(), targetId: 't1', alreadyKnown: true })).toBeTruthy();
  }, 240_000);

  it('covers by a valid study pass and by a pretest that verified the concept; a pretest pass beside a failed answer does not; pretest and test-out are not gated', async () => {
    const { id } = await study('Origini della copertura');
    const accountId = await accountOf(id);
    // A pretest question and a test-out on targets nothing covered: their flows are not gated.
    const runId = randomUUID();
    await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at) VALUES ($1, $2, 'pretest', 'running', $3)", [runId, id, now()]);
    const pretestQuestion = await administerExercise(database.pool, { accountId, projectId: id, commandId: newCommandId(), targetId: 't1', assessmentRunId: runId, level: 2, now: now() });
    expect(pretestQuestion).not.toMatchObject({ kind: 'conflict' });
    await database.pool.query('DELETE FROM exercise_administrations WHERE assessment_run_id = $1', [runId]);
    await database.pool.query('DELETE FROM assessment_runs WHERE id = $1', [runId]);
    const testOut = await administerExercise(database.pool, { accountId, projectId: id, commandId: newCommandId(), targetId: 's1', testOut: true, now: now() });
    expect(testOut).not.toMatchObject({ conflictType: 'target_not_covered' });

    // A pretest pass on t1 beside a failed answer on t2: the concept needs a check, nothing is covered.
    await pretestRun(id, [['t1', 'pass'], ['t2', 'fail']]);
    expect([...await readCoveredTargetIds(database.pool, id, now())]).toEqual([]);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));
    // A valid study pass covers its target.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't2' });
    expect((await client.getProject(id)).coveredTargets).toEqual(['t2']);

    // A pretest that verified the concept (every answer passed) covers every target of the concept.
    const verified = await study('Pretest verificato');
    await pretestRun(verified.id, [['t1', 'pass']]);
    expect([...(await client.getProject(verified.id)).coveredTargets ?? []].sort()).toEqual(['t1', 't2']);
  }, 300_000);

  it('gives a side-panel exercise one return turn after its outcome, refuses a new exercise while it runs, and never comments it twice', async () => {
    const { id } = await study('Ritorno dal pannello', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    const before = tutorRequests.length;
    tutorGate = Promise.withResolvers<void>();
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    expect(tutorRequests.at(-1)).toMatch(/esito_esercizio/);
    // The Tutor comments the outcome before the next exercise.
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('tutor_turn_active'));
    expect((await client.getProject(id)).conversation?.commentingExercise).toBe(true);
    tutorGate.resolve();
    tutorGate = undefined;
    await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'Return turn did not complete.');
    expect((await client.getProject(id)).conversation).not.toHaveProperty('commentingExercise');
    // A redelivery of the outcome and of the turn starts nothing more.
    await database.pool.query("SELECT pg_notify('mentat_tutor_turns', id::text) FROM tutor_turns WHERE project_id = $1", [id]);
    await delay(2_000);
    expect(tutorRequests.length - before).toBe(1);
    expect(await returnTurns(exerciseId)).toHaveLength(1);
  }, 240_000);

  it('gives no return turn on resume to an old side-panel outcome, answered before every exercise had one', async () => {
    const { id, sessionId, activationVersion } = await study('Esito vecchio');
    const old = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'subquery' });
    const away = (await client.getProject(id)).focus;
    const before = tutorRequests.length;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'joins', sessionId });
    const resumed = await eventually(async () => (await database.pool.query<{ status: string; exercise_id: string | null }>("SELECT status, exercise_id FROM tutor_turns WHERE project_id = $1 AND trigger_key LIKE 'resume:%'", [id])).rows,
      (turns) => turns.some(({ status }) => status === 'completed'), 'The resumption turn did not run.');
    // The resumption is an ordinary one: no turn comments the old outcome, which stays history.
    expect(resumed.map((turn) => turn.exercise_id)).toEqual([null]);
    expect(await returnTurns(old)).toEqual([]);
    expect(tutorRequests.length - before).toBe(1);
  }, 240_000);
});

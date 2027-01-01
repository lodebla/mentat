// TAUGHT: a study exercise starts only on a covered target, from every origin (side panel, the Tutor's action). Covered: a delivered
// Tutor explanation or block declares it (`targetIds`), a delivered question declares it and the learner replied to it in its chat section
// (D27: neither an exercise answer nor the composer's exercise request is a reply), a valid pass of a study exercise or test-out, or a pretest that verified its concept
// (`verified_l2`); a pretest answer alone is not. The learner's claim to know it already opens the gate: the panel's «Lo so già», or the
// learner's own words the Tutor quotes. Pretest and test-out are not gated. Every exercise of the active study session has one return turn
// of the Tutor after its outcome, whatever started it; an old side-panel outcome (from before every exercise had one) gets none on resume.
// D28: an outcome prepares the next exercise of its target once, as background work, even past a failed or held preparation; no automatic
// work retries it. The last preparation of a key decides whether a request stops: automatic work that failed or was held never stops a
// request with a learner cause (the panel, a Tutor turn answering a learner's message), which starts one interactive preparation; that
// one, failed or held, stops the next request. A Tutor turn without a learner cause (the return after an outcome) stops at any failure.
// The snapshot publishes the stop the server applies (`preparationStops`), and the panel reads it.
// Seam: public API with real Postgres, web and worker, a controlled HTTP provider; coverage read from the facts (`coverage: 'recorded'`).
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { administerExercise, createDatabase, readCoveredTargetIds, startExerciseReturnTurn, type CommandOutcome, type DatabaseConnection } from '../packages/db/src/index';
import { EXERCISE_REQUEST_MESSAGE } from '../packages/contract/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, tutorRequestContext, tutorTurnDone, type TestEnvironment } from '../packages/testing/src/index';
import { practiceTargets } from '../apps/web/app/study-practice';
import { markForReview } from './fixtures/review-stop';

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

/** A level-2 draft: LEFT JOIN written in a completion without options. */
function writtenItemFor(target: string, itemId: string): object {
  return { knowledgeTarget: target, targetRevision: '1', difficultyBand: 'intermediate', estimatedDurationSeconds: 60, version: 1, status: 'draft', itemId,
    memoryMeasurement: 'recall', level: 2, type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra? Scrivila.',
    ordered: true, spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }] };
}

const tutorScript: { name: string; args: object }[] = [];
const tutorRequests: string[] = [];
let tutorGate: PromiseWithResolvers<void> | undefined;
/** While set, a Tutor request whose context it matches meets a provider outage, so that its turn fails. */
let failTutorRequests: ((context: Record<string, unknown>) => boolean) | null = null;
/** The items (`target:level`) the final decision holds: their preparations end in `hold`. */
const holdKeys = new Set<string>();
/** The items (`target:level`) whose drafts come back at the wrong level: their preparations fail. */
const failKeys = new Set<string>();
/** While set, the draft of its item (`target:level`) waits at the provider until released. */
let draftGate: { key: string; reached: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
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
          const key = `${requested.targetId}:${requested.level}`;
          if (draftGate?.key === key) { draftGate.reached.resolve(); await draftGate.release.promise; }
          output = { item: failKeys.has(key) ? itemFor(requested.targetId, 1, requested.itemId)
            : requested.level === 2 ? writtenItemFor(requested.targetId, requested.itemId) : itemFor(requested.targetId, requested.level, requested.itemId) };
        } else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
        else {
          const draft = (JSON.parse(text) as { draft: { knowledgeTarget: string; level: number } }).draft;
          output = holdKeys.has(`${draft.knowledgeTarget}:${draft.level}`)
            ? { decision: 'hold', rationale: 'Trattenuto dal test.', unresolvedSubstantialIssue: false, item: draft }
            : { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: draft };
        }
        if (input.model === 'tutor' && tutorGate) await tutorGate.promise;
        if (input.model === 'tutor' && failTutorRequests?.(tutorRequestContext(body))) {
          response.writeHead(503, { 'content-type': 'application/json' });
          response.end('{"error":"outage"}');
          return;
        }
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
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins', newChat: true });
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

  /** An evaluated answer of an assessment run (pretest or test-out), or of a test-out outside a run, as the evaluation records it. */
  async function seedRunEvidence(id: string, runId: string | null, targetId: string, outcome: 'pass' | 'fail', testOut = false): Promise<void> {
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
    await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at, question_limit) VALUES ($1, $2, 'pretest', 'running', $3, 15)", [runId, id, now()]);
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

  it('T05: the exercise button cannot testify that the learner already knows an uncovered target', async () => {
    const { id, sessionId, activationVersion } = await study('Una richiesta non è una dichiarazione');
    const message = 'Una LEFT JOIN conserva le righe della tabella di sinistra.';
    tutorScript.push(exerciseAction('t1', { alreadyKnown: { quote: 'fare un esercizio' } }), explainAction(message, ['t1']));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    const view = await eventually(() => client.getProject(id), (state) => state.conversation?.status === 'idle' && state.conversation.entries.length > 1, 'No reply.');
    expect(view.exercises ?? []).toHaveLength(0);
    expect(view.conversation?.entries.at(-1)?.text).toBe(message);
    expect(view.coveredTargets).toEqual(['t1']);
  }, 240_000);

  it('T06: quoting the label of a rephrasing cannot open an exercise on a new target', async () => {
    const { id, sessionId, activationVersion } = await study('Un esempio non attesta conoscenza', explainAction('La LEFT JOIN conserva tutti i clienti.', ['t1']));
    const original = (await client.getProject(id)).conversation!.entries.at(-1)!;
    const base = { sessionId, expectedActivationVersion: activationVersion };
    tutorScript.push(explainAction('Anche chi non ha ordini resta nel risultato.', ['t1']));
    await client.rephraseTutorEntry(id, { ...base, commandId: newCommandId(), entryId: original.entryId, choice: 'example' });
    await expect.poll(async () => (await client.getProject(id)).conversation?.entries.at(-1)?.author).toBe('tutor');
    const message = 'Una INNER JOIN richiede una corrispondenza.';
    tutorScript.push(exerciseAction('t2', { alreadyKnown: { quote: 'con un esempio' } }), explainAction(message, ['t2']));
    await client.sendTutorMessage(id, { ...base, commandId: newCommandId(), text: 'E una INNER JOIN?' });
    const view = await eventually(() => client.getProject(id), (state) => state.conversation?.status === 'idle', 'Tutor still responding.');
    expect(view.exercises ?? []).toHaveLength(0);
    expect(view.conversation?.entries.at(-1)?.text).toBe(message);
  }, 120_000);

  it('T05: the comment can illustrate the answer, not ask for a prediction through an existing or a new block', async () => {
    const prediction = { type: 'predict', question: 'Quanti clienti senza ordini rimangono?', options: ['Tutti', 'Nessuno'], reveal: { text: 'Tutti quelli della tabella di sinistra.' } };
    const opening = { name: 'artifact', args: { ...explainAction('La LEFT JOIN conserva i clienti a sinistra.', ['t1']).args, artifact: prediction } };
    const { id, sessionId, activationVersion } = await study('Illustrare il commento', opening);
    const previous = (await client.getProject(id)).conversation?.entries[0]?.artifacts?.[0];
    expect(previous?.type).toBe('predict');
    tutorScript.push(exerciseAction('t1'));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    const view = await eventually(() => client.getProject(id), (state) => !!state.exercises?.length, 'Missing exercise.');
    const before = tutorRequests.length;
    const comment = 'Le due parti della LEFT JOIN nel tuo esempio.';
    tutorScript.push(
      { name: 'artifact', args: { ...opening.args, artifact: { artifactId: previous!.artifactId, version: previous!.artifactVersion } } },
      opening,
      { name: 'artifact', args: { ...explainAction(comment).args, artifact: { type: 'steps', steps: [
        { text: 'Parti da tutti i clienti.' }, { text: 'Se mancano ordini, i campi di destra restano NULL.' },
      ] } } },
    );
    await answer(id, view.exercises![0]!.exerciseId, { type: 'multiple_choice', selectedOptionIds: ['o1'] });
    const entries = (await client.getProject(id)).conversation!.entries;
    expect(entries.at(-1)).toMatchObject({ text: comment, artifacts: [{ type: 'steps' }] });
    expect(tutorRequests.length - before).toBe(3);
    expect(entries.filter((entry) => entry.artifacts?.[0]?.type === 'predict')).toHaveLength(1);
  }, 240_000);

  it('T05: the exercise announcement names the approved objective of the item, not the model’s guess', async () => {
    const { id, sessionId, activationVersion } = await study('Titolo della prova', explainAction('La LEFT JOIN conserva le righe a sinistra.', ['t1']));
    tutorScript.push(exerciseAction('t1', { presentation: { message: 'Completa una query sui prezzi con una INNER JOIN.' } }));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    const view = await eventually(() => client.getProject(id), (state) => !!state.exercises?.length, 'Missing exercise.');
    expect(view.exercises?.[0]).toMatchObject({ targetId: 't1', phase: 'awaiting_answer' });
    const announcement = view.conversation?.entries.at(-1)?.text;
    expect(announcement).toContain('Spiegare una LEFT JOIN');
    expect(announcement).not.toMatch(/prezzi|INNER JOIN/);
  }, 240_000);

  it('T05: after a requested exercise the Tutor comments even a pass, without starting another exercise or a new question', async () => {
    const { id, sessionId, activationVersion } = await study('Una sola prova', explainAction('La LEFT JOIN conserva le righe a sinistra. La INNER JOIN richiede una corrispondenza.', ['t1', 't2']));
    const request = () => client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    tutorScript.push(exerciseAction('t1'));
    await request();
    const view = await eventually(() => client.getProject(id), (state) => !!state.exercises?.length, 'Missing exercise.');
    const comment = 'Esatto: con LEFT JOIN rimangono anche i clienti senza ordini.';
    const question = 'Passiamo alle subquery?';
    tutorScript.push(exerciseAction('t2'), { name: 'explain', args: { ...explainAction(question).args, question } }, explainAction(comment));
    await answer(id, view.exercises![0]!.exerciseId, { type: 'multiple_choice', selectedOptionIds: ['o1'] });
    const returned = await client.getProject(id);
    expect(returned.exercises).toHaveLength(1);
    expect(returned.conversation?.entries.at(-1)?.text).toBe(comment);
    expect(tutorRequestContext(tutorRequests.at(-1)!).evento).toMatchObject({ tipo: 'esito_esercizio', targetId: 't1', esito: { risultato: 'pass' } });

    tutorScript.push(exerciseAction('t2'));
    await request();
    const next = await eventually(() => client.getProject(id), (state) => state.exercises?.length === 2, 'The next request was ignored.');
    expect(next.exercises?.find((item) => item.phase === 'awaiting_answer')?.targetId).toBe('t2');
  }, 240_000);

  it.each(['request', 'comment'])('T05: a failed %s resumes the original question only after the comment succeeds', async (failure) => {
    const question = 'Che cosa succede senza corrispondenza?';
    const opening = explainAction(`La LEFT JOIN conserva tutte le righe di sinistra. ${question}`, ['t1']);
    const withQuestion = { ...opening, args: { ...opening.args, question } };
    const { id, sessionId, activationVersion } = await study(`Riprova ${failure}`, withQuestion);
    const retry = () => client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    const request = () => client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    async function outage(during: () => Promise<unknown>) {
      failTutorRequests = () => true;
      try {
        await during();
        const failed = await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'failed', 'The turn did not fail.');
        expect(failed.conversation?.pausedQuestion).toBeUndefined();
      } finally { failTutorRequests = null; }
    }
    if (failure === 'request') await outage(request);
    tutorScript.push(exerciseAction('t1'));
    if (failure === 'request') await retry(); else await request();
    const served = await eventually(() => client.getProject(id), (view) => !!view.exercises?.length, 'No exercise after the request.');
    const exerciseId = served.exercises![0]!.exerciseId;
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o2'] } } });
    const finish = () => client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
    if (failure === 'comment') await outage(finish);
    const comment = 'La INNER JOIN scarta i clienti senza ordini.';
    tutorScript.push(explainAction(comment));
    if (failure === 'comment') await retry(); else await finish();
    const done = await eventually(() => client.getProject(id), (view) => view.conversation?.entries.at(-1)?.text === comment, 'Missing comment.');
    expect(done.conversation?.pausedQuestion).toEqual({ entryId: served.conversation!.entries[0]!.entryId, text: question, exerciseId });
    expect(done.exercises).toHaveLength(1);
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

  it('does not take the topic of a rephrasing as a claim of prior knowledge', async () => {
    const { id, sessionId, activationVersion } = await study('Un esempio, non una dichiarazione');
    const entryId = (await client.getProject(id)).conversation!.entries.at(-1)!.entryId;
    const quote = 'la INNER JOIN la so già';
    const chat = { sessionId, expectedActivationVersion: activationVersion };
    tutorScript.push(explainAction('Un esempio di autovalutazione.'));
    await client.rephraseTutorEntry(id, { ...chat, commandId: newCommandId(), entryId, choice: 'example', topic: `come verificare se ${quote}` });
    const start = await eventually(() => client.getProject(id), (view) => view.conversation?.entries.at(-1)?.text === 'Un esempio di autovalutazione.', 'Missing rephrasing.');
    expect(start.coveredTargets).toEqual([]);
    tutorScript.push(exerciseAction('t2', { alreadyKnown: { quote } }), explainAction('Vediamo prima la INNER JOIN.'));
    await client.sendTutorMessage(id, { ...chat, commandId: newCommandId(), text: 'Da dove comincio?' });
    const settled = await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle' && view.conversation.entries.at(-1)?.author === 'tutor', 'No follow-up turn.');
    expect(settled.exercises ?? []).toHaveLength(0);
    expect(settled.conversation!.entries.at(-1)?.text).toBe('Vediamo prima la INNER JOIN.');
    expect(settled.coveredTargets).toEqual([]);
  }, 240_000);

  it('lets the learner’s claim open the gate: the side panel’s «Lo so già», or the learner’s own words the Tutor quotes, never invented ones', async () => {
    const { id, sessionId, activationVersion } = await study('Lo so già');
    const before = tutorRequests.length;
    tutorScript.push(exerciseAction('t2', { alreadyKnown: { quote: 'conosco benissimo le join' } }), exerciseAction('t2', { alreadyKnown: { quote: 'la INNER JOIN la so già' } }));
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Guarda, la INNER JOIN la so già: fammi provare.' });
    const administered = await eventually(() => client.getProject(id), (view) => (view.exercises?.length ?? 0) > 0, 'The quoted claim did not start the exercise.');
    expect(tutorRequests.length - before).toBe(2);
    const served = await database.pool.query("SELECT target_id, selection_decision->>'claimOrigin' AS origin FROM exercise_administrations WHERE id = $1", [administered.exercises![0]!.exerciseId]);
    expect(served.rows[0]).toEqual({ target_id: 't2', origin: 'tutor' });

    const panel = await study('Lo so già dal pannello');
    await expect(client.administerExercise(panel.id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));
    const exerciseId = await administeredExerciseId(client, panel.id, { commandId: newCommandId(), targetId: 't1', alreadyKnown: true });
    expect((await database.pool.query("SELECT selection_decision->>'claimOrigin' AS origin FROM exercise_administrations WHERE id = $1", [exerciseId])).rows[0]).toEqual({ origin: 'panel' });
  }, 240_000);

  it('refuses real words from a denial, a quotation or a previous turn, then admits the current claim', async () => {
    const { id, sessionId, activationVersion } = await study('Di chi è la richiesta?');
    const quote = 'So già quali righe conserva una LEFT JOIN';
    const propose = () => exerciseAction('t1', { alreadyKnown: { quote } });
    const say = (text: string) => client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text });
    tutorScript.push(explainAction('Ne riparliamo.'));
    await say(quote);
    await tutorTurnDone(client, id);
    const messages = [
      `Non è vero che ${quote.toLowerCase()}.`,
      `Il collega dice «${quote}». A me serve un esempio.`,
      'Voglio prima la spiegazione.',
    ];
    for (const [index, text] of messages.entries()) {
      const answer = `Vediamo insieme il caso ${index + 1}.`;
      tutorScript.push(propose(), explainAction(answer));
      await say(text);
      await tutorTurnDone(client, id);
      const view = await client.getProject(id);
      expect(view.conversation?.entries.at(-1)?.text).toBe(answer);
      expect(view.exercises ?? []).toEqual([]);
      expect(view.coveredTargets).toEqual([]);
    }
    tutorScript.push(propose());
    await say(`${quote}. Mettimi alla prova.`);
    await tutorTurnDone(client, id);
    expect((await client.getProject(id)).exercises).toMatchObject([{ targetId: 't1', phase: 'awaiting_answer' }]);
  }, 240_000);

  it('keeps a claim on retry of the failed turn, including at the commit of the exercise', async () => {
    const { id, sessionId, activationVersion } = await study('La mia richiesta interrotta');
    const quote = 'La LEFT JOIN la so già';
    failTutorRequests = () => true;
    try {
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: `${quote}: fammi provare.` });
      await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'failed', 'The turn did not fail.');
    } finally { failTutorRequests = null; }
    tutorScript.push(exerciseAction('t1', { alreadyKnown: { quote } }));
    await client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion });
    await tutorTurnDone(client, id);
    expect((await client.getProject(id)).exercises).toMatchObject([{ targetId: 't1', phase: 'awaiting_answer' }]);
  }, 240_000);

  it('refuses a delayed panel command even after a return to the same node', async () => {
    const { id } = await study('Clic tra due schede');
    const focus = async () => (await client.getProject(id)).focus;
    const view = await client.getProject(id);
    const at = { sessionId: view.focus.activeSessionId!, turnId: view.conversation!.turnId!, expectedActivationVersion: view.focus.activationVersion, targetRevision: '1' };
    const click = (study = at, targetId = 't1') => client.administerExercise(id, { commandId: newCommandId(), targetId, alreadyKnown: true, study });
    const move = async (nodeId: string) => client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: (await focus()).activationVersion, nodeId });
    await expect(click(at, 's1')).rejects.toMatchObject(refusal('target_unavailable'));
    await move('subquery');
    await expect(click()).rejects.toMatchObject({ status: 409, code: 'stale' });
    await move('joins');
    expect((await focus()).activationVersion).toBeGreaterThan(at.expectedActivationVersion);
    await expect(click()).rejects.toMatchObject({ status: 409, code: 'stale' });
    expect((await client.getProject(id)).exercises ?? []).toEqual([]);
  }, 240_000);

  /** The trial a command admitted past the gate: an administration of the project, or a preparation that will administer it (its request). */
  async function admittedTrial(id: string, outcome: CommandOutcome): Promise<Record<string, unknown>> {
    expect(['completed', 'accepted']).toContain(outcome.kind);
    const rows = await database.pool.query<{ trial: Record<string, unknown> }>(
      `SELECT jsonb_build_object('targetId', target_id, 'testOut', test_out, 'assessmentRunId', assessment_run_id) AS trial FROM exercise_administrations WHERE project_id = $1 AND (test_out OR assessment_run_id IS NOT NULL)
       UNION ALL SELECT jsonb_build_object('targetId', administration_request->>'targetId', 'testOut', (administration_request->>'testOut')::boolean, 'assessmentRunId', administration_request->>'assessmentRunId')
       FROM exercise_preparations WHERE project_id = $1 AND (administration_request ? 'testOut' OR administration_request ? 'assessmentRunId')`, [id]);
    expect(rows.rows).toHaveLength(1);
    return rows.rows[0]!.trial;
  }

  it('covers by a valid study pass and by a pretest that verified the concept; a pretest pass beside a failed answer does not; pretest and test-out are not gated', async () => {
    const { id } = await study('Origini della copertura');
    const accountId = await accountOf(id);
    // A pretest question and a test-out on targets nothing covered: their flows are not gated, and the trial is admitted.
    const runId = randomUUID();
    await database.pool.query("INSERT INTO assessment_runs (id, project_id, kind, status, started_at, question_limit) VALUES ($1, $2, 'pretest', 'running', $3, 15)", [runId, id, now()]);
    const pretestQuestion = await administerExercise(database.pool, { accountId, projectId: id, commandId: newCommandId(), targetId: 't1', assessmentRunId: runId, level: 1, now: now() });
    expect(await admittedTrial(id, pretestQuestion)).toMatchObject({ targetId: 't1', assessmentRunId: runId });
    await database.pool.query('DELETE FROM exercise_administrations WHERE assessment_run_id = $1', [runId]);
    await database.pool.query("DELETE FROM exercise_preparations WHERE administration_request->>'assessmentRunId' = $1", [runId]);
    await database.pool.query('DELETE FROM assessment_runs WHERE id = $1', [runId]);
    const testOut = await administerExercise(database.pool, { accountId, projectId: id, commandId: newCommandId(), targetId: 's1', testOut: true, level: 1, now: now() });
    expect(await admittedTrial(id, testOut)).toMatchObject({ targetId: 's1', testOut: true });
    await database.pool.query('DELETE FROM exercise_administrations WHERE project_id = $1 AND test_out', [id]);

    // A pretest pass on t1 beside a failed answer on t2: the concept needs a check, nothing is covered.
    await pretestRun(id, [['t1', 'pass'], ['t2', 'fail']]);
    expect([...await readCoveredTargetIds(database.pool, id, now())]).toEqual([]);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));
    // A valid study pass covers its target.
    await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't2' });
    expect((await client.getProject(id)).coveredTargets).toEqual(['t2']);
    // A valid test-out pass covers its target.
    await seedRunEvidence(id, null, 's1', 'pass', true);
    expect([...(await client.getProject(id)).coveredTargets ?? []].sort()).toEqual(['s1', 't2']);

    // A pretest that verified the concept (every answer passed) covers every target of the concept.
    const verified = await study('Pretest verificato');
    await pretestRun(verified.id, [['t1', 'pass']]);
    expect([...(await client.getProject(verified.id)).coveredTargets ?? []].sort()).toEqual(['t1', 't2']);
  }, 300_000);

  it('covers a block at once and a question only with its own reply, not an exercise answer or a reply to another question', async () => {
    const { id, sessionId, activationVersion } = await study('Domanda e blocco');
    tutorScript.push({ name: 'artifact', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Passo per passo.' },
      artifact: { type: 'steps', steps: [{ text: 'Si confrontano le righe.' }, { text: 'Restano le coppie che corrispondono.' }] }, targetIds: ['t2'] } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Iniziamo dalla INNER JOIN.' });
    await eventually(() => client.getProject(id), (view) => view.coveredTargets?.includes('t2') === true && view.conversation?.status === 'idle', 'The block did not cover t2.');

    // The question declares t1: nothing is covered by it while the learner has not answered.
    tutorScript.push({ name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Quale join usi?' }, response: { kind: 'free_text' }, targetIds: ['t1'] } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'E la LEFT JOIN?' });
    const asked = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Quale join usi?') && view.conversation?.status === 'idle', 'The question was not asked.');
    expect(asked.coveredTargets).toEqual(['t2']);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));
    const coveredInContext = (body: string) => (tutorRequestContext(body).exercises as { targetId: string; covered: boolean }[]).find(({ targetId }) => targetId === 't1')?.covered;

    // An exercise answer is not a reply: after an answer on t2 (and the Tutor's comment of it) t1 is still not covered.
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't2' });
    await answer(id, exerciseId, { type: 'multiple_choice', selectedOptionIds: ['o2'] });
    expect(coveredInContext(tutorRequests.at(-1)!)).toBe(false);
    expect((await client.getProject(id)).coveredTargets).toEqual(['t2']);

    // The composer's exercise request is no reply either: the Tutor's `exercise` on t1 in that turn is refused, and so is the side panel.
    const requested = tutorRequests.length;
    tutorScript.push(exerciseAction('t1'), { name: 'ask', args: { conceptId: 'joins', intent: 'Capire', presentation: { message: 'Prima rispondi alla domanda.' }, response: { kind: 'free_text' } } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: EXERCISE_REQUEST_MESSAGE });
    const shortcut = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Prima rispondi alla domanda.') && view.conversation?.status === 'idle', 'The request was not answered.');
    expect(tutorRequests.length - requested).toBe(2);
    expect(coveredInContext(tutorRequests.at(-1)!)).toBe(false);
    expect(JSON.stringify(shortcut.conversation)).not.toContain('Una prova su t1.');
    expect(shortcut.exercises).toHaveLength(1);
    expect(shortcut.coveredTargets).toEqual(['t2']);
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('target_not_covered'));

    // A message in another session is not a reply to this question either.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'subquery', newChat: true });
    const away = (await client.getProject(id)).focus;
    const subquery = { name: 'explain', args: { conceptId: 'subquery', intent: 'Spiegare', presentation: { message: 'Le subquery.' } } };
    tutorScript.push(subquery, subquery);
    await client.startTutor(id, { commandId: newCommandId(), sessionId: away.activeSessionId!, expectedActivationVersion: away.activationVersion });
    await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle' && view.conversation.entries.length > 0, 'The other session did not open.');
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId: away.activeSessionId!, expectedActivationVersion: away.activationVersion, text: 'Parliamo di subquery.' });
    await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Parliamo di subquery.') && view.conversation?.status === 'idle', 'The other session did not answer.');
    expect((await client.getProject(id)).coveredTargets).toEqual(['t2']);

    // Back in this session, the Tutor still sees t1 as uncovered until its verdict confirms the cited text.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'joins', sessionId });
    await eventually(async () => (await database.pool.query<{ status: string }>("SELECT status FROM tutor_turns WHERE session_id = $1 AND trigger_key LIKE 'resume:%'", [sessionId])).rows,
      (turns) => turns.some(({ status }) => status === 'completed'), 'The session did not resume.');
    const resumed = await client.getProject(id);
    const before = tutorRequests.length;
    const question = asked.conversation!.entries.find((entry) => entry.text === 'Quale join usi?')!;
    tutorScript.push({ name: 'explain', args: { conceptId: 'joins', intent: 'Commentare', presentation: { message: 'Bene.' }, previousAnswer: 'correct' } });
    await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: resumed.focus.activationVersion, text: 'Uso la LEFT JOIN.', replyToEntryId: question.entryId });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    expect(coveredInContext(tutorRequests.at(-1)!)).toBe(false);
    const replied = await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle', 'The reply was not answered.');
    expect([...replied.coveredTargets ?? []].sort()).toEqual(['t1', 't2']);
    expect(await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' })).toBeTruthy();

    // On another project: an undelivered explanation naming s1 covers nothing; an interrupted entry (no action) cannot name a target at all.
    const other = await study('Interrotta');
    const turn = (await database.pool.query<{ id: string }>('SELECT id FROM tutor_turns WHERE session_id = $1 LIMIT 1', [other.sessionId])).rows[0]!.id;
    const entry = (seq: number, action: string | null, interrupted: boolean, delivery: string) => database.pool.query(
      `INSERT INTO tutor_entries (id, session_id, project_id, turn_id, seq, author, text, action, interrupted, delivery_status, covered_target_ids)
       VALUES ($1, $2, $3, $4, $5, 'tutor', 'Le subquery.', $6, $7, $8, ARRAY['s1'])`, [randomUUID(), other.sessionId, other.id, turn, seq, action, interrupted, delivery]);
    await entry(1000, 'explain', false, 'queued');
    await expect(entry(1001, null, true, 'delivered')).rejects.toThrow(/tutor_entries_covered_targets_check/);
    expect((await client.getProject(other.id)).coveredTargets).toEqual([]);
  }, 300_000);

  /** Answers an exercise of the active study session and waits for the Tutor's comment of its outcome. */
  async function answer(id: string, exerciseId: string, response: Extract<Parameters<MentatClient['submitExerciseAnswer']>[1]['answer'], { kind: 'answer' }>['response']): Promise<void> {
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'The outcome was not commented.');
  }

  /** The level-2 preparations of a target, in the order they were requested. */
  const levelTwo = async (id: string, targetId = 't1') => (await database.pool.query<{ work_id: string; status: string; pool: boolean; priority: string; failure: string | null }>(
    `SELECT p.work_id, p.status, p.unlock_ordinal IS NOT NULL AS pool, p.priority, p.failure FROM exercise_preparations p JOIN work_items w ON w.id = p.work_id
     WHERE p.project_id = $1 AND p.target_id = $2 AND p.level = 2 ORDER BY w.accepted_seq, w.accepted_at`, [id, targetId])).rows;
  const settled = (count: number) => (rows: { status: string }[]) => rows.length === count && rows.every(({ status }) => status !== 'pending');
  const stateOf = ({ status, pool, priority }: { status: string; pool: boolean; priority: string }) => ({ status, pool, priority });
  /** What «Mettiti alla prova» shows for t1 (asked at level 2): «unavailable» is «Verifica non disponibile» with «Prepara un nuovo esercizio». */
  const panelState = async (id: string) => practiceTargets(await client.getProject(id), 'joins').find(({ targetId }) => targetId === 't1')!.state;

  /**
   * After automatic work only failed or was held: the panel offers the normal start, and the learner's request starts exactly one
   * interactive preparation; that one, stopped too, stops the next request, and nothing asks again by itself.
   */
  async function learnerRequestPastAutomaticStop(id: string, rows: number, stopped: 'hold' | 'failed'): Promise<void> {
    expect(await panelState(id)).toBe('none');
    expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');
    expect(stateOf((await eventually(() => levelTwo(id), settled(rows + 1), 'The learner\'s request did not prepare level 2.')).at(-1)!))
      .toEqual({ status: stopped, pool: false, priority: 'interactive' });
    expect(await panelState(id)).toBe('unavailable');
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('exercise_unavailable'));
    await delay(6_000);
    expect(await levelTwo(id)).toHaveLength(rows + 1);
  }

  it('after an outcome prepares the next level once past a held preparation, of the pool or of the learner; that attempt, held too, waits for the next outcome', async () => {
    holdKeys.add('t1:2');
    try {
      const { id } = await study('Un tentativo per esito', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
      // The pool's level-2 items were held: the side panel says «Verifica non disponibile» for level 2.
      expect((await levelTwo(id)).map(stateOf)).toEqual(Array(3).fill({ status: 'hold', pool: true, priority: 'background' }));

      // A pass at level 1: its outcome asks for level 2 once, as background work outside the pool's slots. That attempt is held too.
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' }), { type: 'multiple_choice', selectedOptionIds: ['o1'] });
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The outcome did not prepare level 2.')).at(-1)!)).toEqual({ status: 'hold', pool: false, priority: 'background' });
      // No learner command asked for it: the history publishes no cause for its end.
      const ended = (await client.getProjectEventHistory(id, undefined, 100)).events.filter(({ type }) => type === 'exercise_preparation_completed');
      expect(ended.at(-1)).not.toHaveProperty('causedBy');
      // Two automatic failures in a row after one outcome, one new preparation: the pool's reconciliation does not ask again; the
      // learner's request starts one interactive preparation, held too, and nothing more follows.
      await learnerRequestPastAutomaticStop(id, 4, 'hold');

      // The learner's «Prepara un nuovo esercizio» readies one. While it is answered, a second explicit request is held: failed work the
      // learner asked for is not retried by any request either, but the outcome of that exercise is worth a new attempt of its own.
      holdKeys.delete('t1:2');
      await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 2 });
      await eventually(() => levelTwo(id), settled(6), 'The explicit preparation did not end.');
      const second = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      holdKeys.add('t1:2');
      await client.prepareExercise(id, { commandId: newCommandId(), targetId: 't1', level: 2 });
      await eventually(() => levelTwo(id), settled(7), 'The explicit preparation did not end.');
      await answer(id, second, { type: 'completion', answers: [{ spaceId: 's1', value: 'INNER JOIN' }] });
      const after = await eventually(() => levelTwo(id), settled(8), 'The second outcome did not prepare level 2.');
      expect(after.slice(5).map(({ status }) => status)).toEqual(['admitted', 'hold', 'hold']);
      expect(after.at(-1)!.priority).toBe('background');
      // The last preparation is that held attempt, automatic: the older explicit hold does not come back. The learner's request starts one
      // interactive preparation, and that one stops the next request.
      expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');
      expect(stateOf((await eventually(() => levelTwo(id), settled(9), 'The learner\'s request did not prepare level 2.')).at(-1)!))
        .toEqual({ status: 'hold', pool: false, priority: 'interactive' });
      expect(await panelState(id)).toBe('unavailable');
    } finally { holdKeys.delete('t1:2'); }
  }, 420_000);

  it('after an outcome retries a failed level once, and that attempt failing too asks nothing more; a target stopped for review meanwhile gets no item', async () => {
    failKeys.add('t1:2');
    failKeys.add('t2:2');
    try {
      const { id } = await study('Due guasti di fila', explainAction('Le join, passo per passo.', ['t1', 't2']));
      expect((await eventually(() => levelTwo(id), settled(3), 'The pool did not settle.')).map(({ status }) => status)).toEqual(['failed', 'failed', 'failed']);

      // Failed, then failed again after one outcome: exactly one new preparation. The learner's request starts one interactive
      // preparation, which fails too: it stops the next request, and no automatic attempt follows.
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' }), { type: 'multiple_choice', selectedOptionIds: ['o1'] });
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The outcome did not prepare level 2.')).at(-1)!)).toEqual({ status: 'failed', pool: false, priority: 'background' });
      await learnerRequestPastAutomaticStop(id, 4, 'failed');

      // The attempt of an outcome on t2 is running when t2's level 2 is stopped for review (E18): it is admitted to no pool.
      expect((await eventually(() => levelTwo(id, 't2'), settled(3), 'The pool did not settle.')).map(({ status }) => status)).toEqual(['failed', 'failed', 'failed']);
      failKeys.delete('t2:2');
      draftGate = { key: 't2:2', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't2' }), { type: 'multiple_choice', selectedOptionIds: ['o1'] });
      await draftGate.reached.promise;
      await markForReview(database, id, 't2', now());
      draftGate.release.resolve();
      const stopped = (await eventually(() => levelTwo(id, 't2'), settled(4), 'The attempt did not end.')).at(-1)!;
      expect({ ...stateOf(stopped), failure: stopped.failure }).toEqual({ status: 'failed', pool: false, priority: 'background', failure: 'target_under_review' });
    } finally { failKeys.clear(); draftGate?.release.resolve(); draftGate = null; }
  }, 420_000);

  it('lets the Tutor’s return after an outcome stop at the failed attempt of that outcome, even with a message queued behind it; a learner’s message asking for an exercise passes it once', async () => {
    holdKeys.add('t1:2');
    try {
      const { id, sessionId, activationVersion } = await study('Ritorno senza richiesta', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
      expect((await levelTwo(id)).map(stateOf)).toEqual(Array(3).fill({ status: 'hold', pool: true, priority: 'background' }));
      const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      // The pass at level 1 asks for level 2 once; the return turn waits at the provider until that attempt was held, then asks for an
      // exercise on t1 by itself. Meanwhile the learner writes about something else: the message waits behind the turn, which does not
      // answer it. No learner asked, so the held attempt stops the return and the Tutor says something else; then it answers the message.
      const before = tutorRequests.length;
      tutorGate = Promise.withResolvers<void>();
      tutorScript.push(exerciseAction('t1'), explainAction('Ne riparliamo più avanti.'), explainAction('Ecco la risposta alla domanda.'));
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The outcome did not prepare level 2.')).at(-1)!)).toEqual({ status: 'hold', pool: false, priority: 'background' });
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Intanto: le subquery sono lente?' });
      tutorGate.resolve();
      tutorGate = undefined;
      await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'The outcome was not commented.');
      expect(await levelTwo(id)).toHaveLength(4);
      const answered = await eventually(() => client.getProject(id), (view) => JSON.stringify(view.conversation).includes('Ecco la risposta alla domanda.') && view.conversation?.status === 'idle', 'The queued message was not answered.');
      expect(tutorRequests.length - before).toBe(3);
      expect(JSON.stringify(answered.conversation)).not.toContain('Una prova su t1.');

      // The learner asks for an exercise: the Tutor's `exercise` in the turn that answers starts exactly one interactive preparation.
      tutorScript.push(exerciseAction('t1'));
      await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Vorrei fare un esercizio sulla LEFT JOIN.' });
      expect(stateOf((await eventually(() => levelTwo(id), settled(5), 'The learner\'s request did not prepare level 2.')).at(-1)!)).toEqual({ status: 'hold', pool: false, priority: 'interactive' });
      await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle', 'The conversation did not settle.');
      await delay(6_000);
      expect(await levelTwo(id)).toHaveLength(5);
    } finally { holdKeys.delete('t1:2'); }
  }, 420_000);

  it('keeps a retried return unattended: with no learner message it stops at the failed attempt of its outcome', async () => {
    holdKeys.add('t1:2');
    try {
      const { id } = await study('Ritorno ripreso', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
      expect((await levelTwo(id)).map(stateOf)).toEqual(Array(3).fill({ status: 'hold', pool: true, priority: 'background' }));
      const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      // The return of the pass fails at the provider; the outcome's attempt at level 2 is held.
      failTutorRequests = (context) => 'evento' in context;
      try {
        await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
        await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
        await eventually(() => outcomeTurns(exerciseId), (turns) => turns.join() === 'failed', 'The return did not fail.');
      } finally { failTutorRequests = null; }
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The outcome did not prepare level 2.')).at(-1)!)).toEqual({ status: 'hold', pool: false, priority: 'background' });
      // «Riprova» with no learner message: the retried return asks for an exercise on t1 by itself and is stopped like the first one.
      const before = tutorRequests.length;
      tutorScript.push(exerciseAction('t1'), explainAction('Ne riparliamo più avanti.'));
      const focus = (await client.getProject(id)).focus;
      await client.retryTutor(id, { commandId: newCommandId(), sessionId: focus.activeSessionId!, expectedActivationVersion: focus.activationVersion });
      await eventually(() => outcomeTurns(exerciseId), (turns) => turns.join() === 'completed,failed', '«Riprova» did not comment the outcome.');
      expect(tutorRequests.length - before).toBe(2);
      expect(JSON.stringify((await client.getProject(id)).conversation)).not.toContain('Una prova su t1.');
      expect(await levelTwo(id)).toHaveLength(4);
    } finally { holdKeys.delete('t1:2'); }
  }, 420_000);

  it('keeps an automatic preparation subject to the review stop when the Tutor promotes it, and reserves the chat for that trial', async () => {
    failKeys.add('t1:2');
    try {
      const { id } = await study('Preparazione automatica in revisione', explainAction('Le due join.', ['t1', 't2']));
      await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
      failKeys.delete('t1:2');
      draftGate = { key: 't1:2', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      await database.pool.query("UPDATE exercise_preparations SET unlock_ordinal = NULL WHERE project_id = $1 AND target_id = 't1' AND level = 2 AND unlock_ordinal = 0", [id]);
      await draftGate.reached.promise;
      tutorScript.push(exerciseAction('t1'));
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't2' }), { type: 'multiple_choice', selectedOptionIds: ['o1'] });
      expect(stateOf((await levelTwo(id)).at(-1)!)).toMatchObject({ status: 'pending', priority: 'interactive' });
      await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't2' })).rejects.toMatchObject(refusal('exercise_preparation_in_progress'));
      await markForReview(database, id, 't1', now());
      draftGate.release.resolve();
      const stopped = await eventually(() => levelTwo(id), settled(4), 'The promoted preparation did not finish.');
      expect(stopped.at(-1)).toMatchObject({ status: 'failed', failure: 'target_under_review' });
      expect((await client.getProject(id)).exercises?.some((exercise) => exercise.phase === 'awaiting_answer')).toBe(false);
    } finally { failKeys.clear(); draftGate?.release.resolve(); draftGate = null; }
  }, 420_000);

  it('keeps a pool slot that a return with no learner message took over automatic: its failure does not stop the learner’s «Inizia»', async () => {
    failKeys.add('t1:2');
    try {
      const { id } = await study('Slot preso dal ritorno', explainAction('Le join, passo per passo.', ['t1', 't2']));
      expect((await eventually(() => levelTwo(id), settled(3), 'The pool did not settle.')).map(stateOf)).toEqual(Array(3).fill({ status: 'failed', pool: true, priority: 'background' }));
      await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
      // A pool slot of t1 at level 2 is filled again (freed here, so that the reconciliation fills it): its draft waits at the provider.
      draftGate = { key: 't1:2', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      await database.pool.query("UPDATE exercise_preparations SET unlock_ordinal = NULL WHERE project_id = $1 AND target_id = 't1' AND level = 2 AND unlock_ordinal = 0", [id]);
      await draftGate.reached.promise;
      // An outcome on t2: its return, answering no learner message, asks for an exercise on t1 and takes the pending slot over.
      tutorScript.push(exerciseAction('t1'));
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't2' }), { type: 'multiple_choice', selectedOptionIds: ['o1'] });
      expect(stateOf((await levelTwo(id)).at(-1)!)).toEqual({ status: 'pending', pool: true, priority: 'interactive' });
      draftGate.release.resolve();
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The slot did not end.')).at(-1)!)).toEqual({ status: 'failed', pool: true, priority: 'interactive' });
      // That slot stays automatic work: the learner's «Inizia» is accepted and starts one interactive preparation of its own.
      await tutorTurnDone(client, id);
      expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');
      expect(stateOf((await eventually(() => levelTwo(id), settled(5), 'The learner\'s request did not end.')).at(-1)!)).toEqual({ status: 'failed', pool: false, priority: 'interactive' });
      expect(await panelState(id)).toBe('unavailable');
    } finally { failKeys.clear(); draftGate?.release.resolve(); draftGate = null; }
  }, 420_000);

  it('publishes the stop the server applies: the last preparation decides, not an older explicit failure behind later pool work', async () => {
    failKeys.add('t1:2');
    try {
      const { id } = await study('Una sola fermata', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
      expect((await eventually(() => levelTwo(id), settled(3), 'The pool did not settle.')).map(stateOf)).toEqual(Array(3).fill({ status: 'failed', pool: true, priority: 'background' }));
      await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
      // The learner's request at level 2 fails: an explicit failure.
      expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');
      expect(stateOf((await eventually(() => levelTwo(id), settled(4), 'The learner\'s request did not end.')).at(-1)!)).toEqual({ status: 'failed', pool: false, priority: 'interactive' });
      // Later pool work of the key (a slot freed here, so that the reconciliation fills it again): one job admits an item, which the
      // learner answers; the last one fails.
      const freeSlot = (ordinal: number) => database.pool.query("UPDATE exercise_preparations SET unlock_ordinal = NULL WHERE project_id = $1 AND target_id = 't1' AND level = 2 AND unlock_ordinal = $2", [id, ordinal]);
      failKeys.delete('t1:2');
      await freeSlot(1);
      expect(stateOf((await eventually(() => levelTwo(id), settled(5), 'The pool did not fill the slot.')).at(-1)!)).toEqual({ status: 'admitted', pool: true, priority: 'background' });
      await answer(id, await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' }), { type: 'completion', answers: [{ spaceId: 's1', value: 'INNER JOIN' }] });
      failKeys.add('t1:2');
      await freeSlot(2);
      expect(stateOf((await eventually(() => levelTwo(id), settled(6), 'The pool did not fill the slot.')).at(-1)!)).toEqual({ status: 'failed', pool: true, priority: 'background' });

      // The last preparation is automatic work that failed: no stop is published, the panel offers the start, and the server accepts it.
      expect((await client.getProject(id)).preparationStops ?? []).toEqual([]);
      expect(await panelState(id)).toBe('none');
      expect((await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).status).toBe('accepted');
      const stopped = (await eventually(() => levelTwo(id), settled(7), 'The learner\'s request did not end.')).at(-1)!;
      expect(stateOf(stopped)).toEqual({ status: 'failed', pool: false, priority: 'interactive' });
      // That one stops the next request: the snapshot names it, the panel offers «Prepara un nuovo esercizio», the server refuses.
      expect((await client.getProject(id)).preparationStops).toEqual([{ targetId: 't1', targetRevision: '1', level: 2, workId: stopped.work_id }]);
      expect(await panelState(id)).toBe('unavailable');
      await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('exercise_unavailable'));
    } finally { failKeys.clear(); }
  }, 420_000);

  it('delivers a pending trial to its requesting chat only, even when both chats study the same node', async () => {
    failKeys.add('t1:2');
    try {
      const { id, sessionId, activationVersion } = await study('Stesso nodo, due chat', explainAction('Le due join.', ['t1']));
      await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
      failKeys.delete('t1:2');
      draftGate = { key: 't1:2', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      const first = await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' });
      if (first.status !== 'accepted') throw new Error('Expected to wait for a fresh exercise.');
      await draftGate.reached.promise;
      const sameChat = await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' });
      expect(sameChat).toMatchObject({ status: 'accepted', workId: first.workId });
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'joins', newChat: true });
      const whileWaiting = await client.getProject(id);
      expect(whileWaiting.exercisePreparations?.filter((item) => item.pendingSessionId)).toMatchObject([{ workId: first.workId, pendingSessionId: sessionId }]);
      const other = whileWaiting.focus;
      expect(other.activeSessionId).not.toBe(sessionId);
      await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1', alreadyKnown: true })).rejects.toMatchObject(refusal('exercise_preparation_in_progress'));
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: other.activationVersion, nodeId: 'joins', sessionId });
      draftGate.release.resolve();
      const delivered = await eventually(() => client.getProject(id), (view) => !!view.exercises?.some((exercise) => exercise.phase === 'awaiting_answer'), 'No trial delivered.');
      expect(delivered.exercises?.filter((exercise) => exercise.phase === 'awaiting_answer')).toMatchObject([{ sessionId, targetId: 't1' }]);
      expect(delivered.exercisePreparations?.some((item) => item.pendingSessionId)).toBe(false);
    } finally { failKeys.clear(); draftGate?.release.resolve(); draftGate = null; }
  }, 240_000);

  it('keeps the active chat free to practise when a preparation is delivered to a suspended chat', async () => {
    failKeys.add('t1:2');
    try {
      const { id, sessionId, activationVersion } = await study('Consegna altrove', explainAction('Le due join.', ['t1']));
      await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' });
      failKeys.delete('t1:2');
      draftGate = { key: 't1:2', reached: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      const first = await client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' });
      expect(first.status).toBe('accepted');
      await draftGate.reached.promise;
      const next = await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'joins', newChat: true });
      const active = next.refs.sessionId!;
      const { focus } = await client.getProject(id);
      tutorScript.push(explainAction('La seconda chat studia la INNER JOIN.', ['t2']));
      await client.startTutor(id, { commandId: newCommandId(), sessionId: active, expectedActivationVersion: focus.activationVersion });
      const opened = await eventually(() => client.getProject(id), (view) => view.conversation?.status === 'idle' && !!view.conversation.turnId, 'Missing new turn.');
      draftGate.release.resolve();
      await eventually(() => client.getProject(id), (view) => !!view.exercises?.some((e) => e.sessionId === sessionId && e.phase === 'awaiting_answer'), 'No trial delivered to the first chat.');
      const studyAnchor = { sessionId: active, turnId: opened.conversation!.turnId!, expectedActivationVersion: focus.activationVersion, targetRevision: '1' };
      const receipt = await client.administerExercise(id, { commandId: newCommandId(), targetId: 't2', study: studyAnchor });
      expect(receipt.status).toBe('completed');
      expect((await client.getProject(id)).exercises).toEqual(expect.arrayContaining([
        expect.objectContaining({ sessionId, targetId: 't1', phase: 'awaiting_answer' }),
        expect.objectContaining({ sessionId: active, targetId: 't2', phase: 'awaiting_answer' }),
      ]));
    } finally { failKeys.clear(); draftGate?.release.resolve(); draftGate = null; }
  }, 240_000);

  it('keeps one open study trial when two tabs start different goals and replays the winning command', async () => {
    const { id } = await study('Due richieste simultanee', explainAction('Le due join.', ['t1', 't2']));
    const commands = ['t1', 't2'].map((targetId) => ({ commandId: newCommandId(), targetId }));
    const attempts = await Promise.allSettled(commands.map((command) => client.administerExercise(id, command)));
    const [winner] = attempts.filter((attempt) => attempt.status === 'fulfilled');
    const [loser] = attempts.filter((attempt) => attempt.status === 'rejected');
    expect(loser?.reason).toMatchObject(refusal('exercise_answer_required'));
    const opened = (await client.getProject(id)).exercises!.filter((exercise) => exercise.phase === 'awaiting_answer');
    expect(opened).toHaveLength(1);
    expect(loser?.reason).toMatchObject({ details: { factId: opened[0]!.exerciseId } });
    expect(await client.administerExercise(id, commands[attempts.indexOf(winner!)]!)).toEqual(winner!.value);
  }, 240_000);

  it('gives a side-panel exercise one return turn after its outcome, refuses a new exercise while it runs, and never comments it twice', async () => {
    const { id } = await study('Ritorno dal pannello', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
    const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
    const before = tutorRequests.length;
    tutorGate = Promise.withResolvers<void>();
    await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
    await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    // The turn takes the outcome as its event: this exercise, passed.
    expect(tutorRequestContext(tutorRequests.at(-1)!).evento).toMatchObject({ tipo: 'esito_esercizio', targetId: 't1', livello: 1, esito: { risultato: 'pass' } });
    // The Tutor comments the outcome before the next exercise.
    await expect(client.administerExercise(id, { commandId: newCommandId(), targetId: 't1' })).rejects.toMatchObject(refusal('tutor_turn_active'));
    expect((await client.getProject(id)).conversation?.commentingExercise).toBe(true);
    tutorGate.resolve();
    tutorGate = undefined;
    await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'Return turn did not complete.');
    expect((await client.getProject(id)).conversation).not.toHaveProperty('commentingExercise');
    // A redelivery of the outcome (the scheduler entered again) and of the turn starts nothing more.
    expect(await scheduleOutcome(id, exerciseId)).toBeNull();
    await database.pool.query("SELECT pg_notify('mentat_tutor_turns', id::text) FROM tutor_turns WHERE project_id = $1", [id]);
    await delay(2_000);
    expect(tutorRequests.length - before).toBe(1);
    expect(await returnTurns(exerciseId)).toHaveLength(1);
  }, 240_000);

  /** The outcome of an exercise reaches the return scheduler, as the evaluation's commit does: under the project's lock. */
  async function scheduleOutcome(id: string, exerciseId: string): Promise<string | null> {
    const connection = await database.pool.connect();
    try {
      await connection.query('BEGIN');
      await connection.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [id]);
      const turnId = await startExerciseReturnTurn(connection, { exerciseId, trigger: { kind: 'outcome' }, now: now() });
      await connection.query('COMMIT');
      return turnId;
    } catch (error) { await connection.query('ROLLBACK'); throw error; } finally { connection.release(); }
  }

  it('comments on resume an outcome that arrived while its session was suspended', async () => {
    const { id, sessionId, activationVersion } = await study('Esito mentre altrove');
    const exerciseId = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'subquery', newChat: true });
    // The outcome commits while «joins» is suspended: no turn starts now, the return is owed to that session.
    expect(await scheduleOutcome(id, exerciseId)).toBeNull();
    expect(await returnTurns(exerciseId)).toEqual([]);
    const away = (await client.getProject(id)).focus;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'joins', sessionId });
    await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'The owed return did not run on resume.');
    expect(tutorRequestContext(tutorRequests.at(-1)!).evento).toMatchObject({ tipo: 'esito_esercizio', targetId: 't1' });
    expect((await database.pool.query('SELECT 1 FROM tutor_deferred_returns WHERE exercise_id = $1', [exerciseId])).rowCount).toBe(0);
  }, 240_000);

  it('starts the return that waited for a Tutor turn when that turn fails', async () => {
    const { id, sessionId, activationVersion } = await study('Turno fallito', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
    const exerciseId = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    const before = tutorRequests.length;
    tutorGate = Promise.withResolvers<void>();
    failTutorRequests = (context) => !('evento' in context);
    try {
      const sent = await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Una domanda.' });
      await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
      // The outcome arrives while that turn runs: its return waits.
      expect(await scheduleOutcome(id, exerciseId)).toBeNull();
      expect((await database.pool.query('SELECT 1 FROM tutor_deferred_returns WHERE exercise_id = $1', [exerciseId])).rowCount).toBe(1);
      tutorGate.resolve();
      tutorGate = undefined;
      // The turn meets a provider outage and fails; the outcome is commented all the same.
      await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'The waiting return did not start after the failure.');
      expect((await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE id = $1', [sent.refs.turnId])).rows[0]!.status).toBe('failed');
    } finally { failTutorRequests = null; }
  }, 240_000);

  /** The outcome turns of an exercise, whatever their key (a «Riprova» has its own). */
  const outcomeTurns = async (exerciseId: string) => (await database.pool.query<{ status: string }>(
    "SELECT status FROM tutor_turns WHERE exercise_id = $1 AND trigger_key LIKE 'outcome:%' ORDER BY status", [exerciseId])).rows.map(({ status }) => status);

  it('starts the return that waited for a Tutor turn when web restarts before that turn saved an answer', async () => {
    const { id, sessionId, activationVersion } = await study('Riavvio', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
    const exerciseId = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    const before = tutorRequests.length;
    const gate = Promise.withResolvers<void>();
    tutorGate = gate;
    const sent = await client.sendTutorMessage(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: activationVersion, text: 'Una domanda.' });
    await expect.poll(() => tutorRequests.length - before, { timeout: 90_000 }).toBe(1);
    expect(await scheduleOutcome(id, exerciseId)).toBeNull();
    // Web stops while the provider has not answered: the recovery finds no saved output.
    tutorGate = undefined;
    await environment.restart();
    gate.resolve();
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await eventually(() => returnTurns(exerciseId), (turns) => turns.length === 1 && turns[0]!.status === 'completed', 'The waiting return did not start after the recovery.');
    expect((await database.pool.query<{ status: string }>('SELECT status FROM tutor_turns WHERE id = $1', [sent.refs.turnId])).rows[0]!.status).toBe('failed');
    // The interrupted invocation keeps its uncertain classification.
    expect((await database.pool.query<{ status: string }>('SELECT status FROM provider_attempts WHERE tutor_turn_id = $1', [sent.refs.turnId])).rows.map(({ status }) => status)).toEqual(['uncertain']);
  }, 300_000);

  it('comments an owed outcome once: a comment that succeeded through «Riprova» is not repeated on the next resume', async () => {
    const { id, sessionId, activationVersion } = await study('Riprova del ritorno');
    const exerciseId = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'subquery', newChat: true });
    expect(await scheduleOutcome(id, exerciseId)).toBeNull();
    // On resume the owed comment fails.
    failTutorRequests = (context) => 'evento' in context;
    try {
      const away = (await client.getProject(id)).focus;
      await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: away.activationVersion, nodeId: 'joins', sessionId });
      await eventually(() => outcomeTurns(exerciseId), (turns) => turns.join() === 'failed', 'The owed comment did not fail.');
    } finally { failTutorRequests = null; }
    // «Riprova» comments it.
    const resumed = (await client.getProject(id)).focus;
    await client.retryTutor(id, { commandId: newCommandId(), sessionId, expectedActivationVersion: resumed.activationVersion });
    await eventually(() => outcomeTurns(exerciseId), (turns) => turns.join() === 'completed,failed', '«Riprova» did not comment the outcome.');
    // Away and back: an ordinary resumption, no second comment.
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: resumed.activationVersion, nodeId: 'subquery', newChat: true });
    const awayAgain = (await client.getProject(id)).focus;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: awayAgain.activationVersion, nodeId: 'joins', sessionId });
    await eventually(async () => (await database.pool.query<{ status: string; exercise_id: string | null }>("SELECT status, exercise_id FROM tutor_turns WHERE session_id = $1 AND trigger_key LIKE 'resume:%'", [sessionId])).rows,
      (turns) => turns.some(({ status, exercise_id }) => status === 'completed' && exercise_id === null), 'The resumption turn did not run.');
    expect(await outcomeTurns(exerciseId)).toEqual(['completed', 'failed']);
  }, 300_000);

  it('without a configured Tutor an outcome starts no turn and the next exercise is not held', async () => {
    const { id } = await study('Senza Tutor', explainAction('Una LEFT JOIN conserva le righe.', ['t1']));
    const removed = await database.pool.query<{ row: object }>("DELETE FROM model_role_configurations WHERE role = 'tutor' RETURNING to_jsonb(model_role_configurations.*) AS row");
    try {
      const before = tutorRequests.length;
      const exerciseId = await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't1' });
      await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
      await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
      await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'The exercise was not evaluated.');
      expect(await returnTurns(exerciseId)).toEqual([]);
      // The next exercise (t2 has a ready item; the learner says to know it) opens at once.
      expect(await administeredExerciseId(client, id, { commandId: newCommandId(), targetId: 't2', alreadyKnown: true })).toBeTruthy();
      expect(tutorRequests.length - before).toBe(0);
    } finally {
      for (const { row } of removed.rows) await database.pool.query('INSERT INTO model_role_configurations SELECT * FROM jsonb_populate_record(NULL::model_role_configurations, $1::jsonb)', [JSON.stringify(row)]);
    }
  }, 240_000);

  it('gives no return turn on resume to an old side-panel outcome, answered before every exercise had one', async () => {
    const { id, sessionId, activationVersion } = await study('Esito vecchio');
    const old = (await seedStudyPass(environment.databaseUrl, { projectId: id, targetId: 't1' }))!;
    await client.activateSession(id, { commandId: newCommandId(), expectedActivationVersion: activationVersion, nodeId: 'subquery', newChat: true });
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

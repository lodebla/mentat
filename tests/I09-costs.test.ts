// I09: the costs of a project (`GET /api/projects/:id/costs`) per session and role, with their provenance: reported amounts, estimates,
// equivalent consumption, calls never executed and calls without a known cost, never turning unknown into zero; and the cost of the continuity
// and compaction summaries, driven through `ensureSummary` against the real database and deterministic interleavings, never against timing.
// The controlled provider reports an amount for the Tutor calls of a project, unless the project's goal carries the `unpriced` sentinel.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CredentialVault } from '../packages/secrets/src/vault';
import { createDatabase, eraseTargetedObject, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';
import { ensureSummary, type SummaryResult } from '../apps/worker/src/context-summaries';

type Pool = DatabaseConnection['pool'];

let environment: TestEnvironment;
let server: Server;
let client: MentatClient;
let database: DatabaseConnection;
let accountId = '';
let cookie = '';
const performanceId = crypto.randomUUID();
/** In the goal of a project, this sentinel makes its Tutor calls return no usage: every call of the project has no known cost. */
const unpriced = crypto.randomUUID();
/** The Tutor actions scripted for a project, keyed by a sentinel in its goal: the Tutor's context carries the goal, so no turn of another project takes them. */
const tutorScripts = new Map<string, object[]>();
/** Tutor requests of the unpriced sessions with no script: every third one asks, the others explain. */
let unscriptedTutorRequests = 0;
/** While set, the next compaction summary request is held until the test releases it. */
let hold: { arrived: PromiseWithResolvers<void>; release: PromiseWithResolvers<void> } | null = null;
let summaryCount = 0;
/** What the next summary requests get: an answer, an HTTP 429, or a stream that returns its usage and is then cut. */
let summaryMode: 'ok' | 'rate_limited' | 'cut_after_usage' = 'ok';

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

type ChatMessage = { role: string; content: string | { text?: string }[] };
const userText = (messages: ChatMessage[]): string => {
  const content = messages.findLast((message) => message.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
};
type SummaryInput = { kind: string; entries: { seq: number; author: string; text: string; attachments?: (string | { attachmentId: string; name: string })[] }[] };
const summaryInput = (messages: ChatMessage[]): SummaryInput => JSON.parse(/<dati_non_attendibili>([\s\S]*)<\/dati_non_attendibili>/.exec(userText(messages))![1]!) as SummaryInput;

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
async function administered(topic: string, goalNote = ''): Promise<{ id: string; sessionId: string; exerciseId: string }> {
  const key = crypto.randomUUID();
  tutorScripts.set(key, [{ name: 'exercise', args: { conceptId: 'joins', knowledgeTarget: 't1', level: 1, intent: 'Verificare', presentation: { message: 'Una prova.' } } }]);
  const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Join e subquery ${key}${goalNote}`, expectedCapabilities: 'Scrivere query' } });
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

beforeAll(async () => {
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8'); });
    request.on('end', async () => {
      const input = JSON.parse(body) as { model: string; tools: { function: { name: string } }[]; messages: ChatMessage[] };
      if (input.model === 'summary' && hold && summaryInput(input.messages).kind === 'compaction') {
        const current = hold;
        hold = null;
        current.arrived.resolve();
        await current.release.promise;
      }
      if (input.model === 'summary' && summaryMode === 'rate_limited') { response.writeHead(429, { 'content-type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'rate limited' } })); return; }
      if (input.model === 'summary' && summaryMode === 'cut_after_usage') {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        response.write(`data: ${JSON.stringify({ id: 'cut', object: 'chat.completion.chunk', created: 1, model: 'cut', choices: [{ index: 0, delta: { content: 'in corso' } }], usage: { prompt_tokens: 500, completion_tokens: 7 } })}\n\n`);
        setTimeout(() => response.destroy(), 50);
        return;
      }
      let name = input.tools[0]!.function.name;
      const preparation = name === 'submit_exercise_draft' || name === 'submit_exercise_decision' ? JSON.parse(userText(input.messages)) as { itemId?: string; draft?: object } : {};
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
      else if (input.model === 'summary') {
        summaryCount += 1;
        const cited = summaryInput(input.messages).entries.flatMap((entry) => (entry.attachments ?? []).flatMap((attachment) => typeof attachment === 'string' ? [] : [attachment.attachmentId]));
        output = { summary: `Sintesi n${summaryCount}`, attachments: cited.map((attachmentId) => ({ attachmentId, relevance: 'serve per gli esempi' })) };
      }
      else if (input.model === 'tutor') {
        const script = [...tutorScripts].find(([key]) => body.includes(key))?.[1];
        let next = script?.shift() as { name: string; args: object } | undefined;
        if (!next && !script && body.includes(unpriced)) {
          unscriptedTutorRequests += 1;
          next = unscriptedTutorRequests % 3 === 0
            ? { name: 'ask', args: { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Domanda ${unscriptedTutorRequests}?` }, response: { kind: 'free_text' } } }
            : { name: 'explain', args: { conceptId: 'joins', intent: 'Rispondere', presentation: { message: `Risposta ${unscriptedTutorRequests}.` } } };
        }
        next ??= { name: 'explain', args: { conceptId: 'joins', intent: 'Spiegare', presentation: { message: 'Spiegazione.' } } };
        name = next.name;
        output = next.args;
      }
      else if (name === 'submit_exercise_draft') output = { item: { ...poolItem, itemId: preparation.itemId } };
      else if (name === 'submit_solver_feedback') output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
      else output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: preparation.draft };
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }] })}\n\n`);
      // The Tutor communicates its amount and its cache tokens (unless its project is unpriced); the Solver only its tokens; every other role returns no usage at all.
      const usage = input.model === 'tutor' && !body.includes(unpriced)
        ? { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 300 }, cost_usd: 0.0125 }
        : input.model === 'solver' ? { prompt_tokens: 200, completion_tokens: 20 } : undefined;
      response.write(`data: ${JSON.stringify({ id: 'controlled', object: 'chat.completion.chunk', created: 1, model: 'controlled', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], ...(usage ? { usage } : {}) })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Provider not listening');

  // The default compaction threshold keeps the Tutor flow from summarizing by itself: the summary tests call `ensureSummary` directly.
  environment = await createTestEnvironment({ startWeb: true, startWorker: true });
  database = createDatabase(environment.databaseUrl);
  client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i09-costs@example.test', password: 'a-long-i09-costs-password', birthYear: 1990 });
  // The only account so far: the bootstrapped one.
  accountId = (await database.pool.query<{ id: string }>('SELECT id FROM accounts LIMIT 1')).rows[0]!.id;
  await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
  const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
  const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
  for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer'], ['tutor', 'tutor'], ['continuity_summary', 'summary']] as const) {
    await client.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
  }
  for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  process.env.MENTAT_MASTER_KEY_FILE = environment.masterKeyFile;
}, 180_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
  if (server?.listening) { const closed = once(server, 'close'); server.closeAllConnections(); server.close(); await closed; }
}, 60_000);

async function evaluatedPass(topic: string, goalNote = '') {
  const administeredExercise = await administered(topic, goalNote);
  const { id, exerciseId } = administeredExercise;
  await client.submitExerciseAnswer(id, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } } });
  await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'difficulty_pending', 'Difficulty phase missing.');
  await client.closeExerciseDifficulty(id, { commandId: newCommandId(), exerciseId, choice: 'easy' });
  const evaluated = await eventually(() => client.getExercise(id, exerciseId), (view) => view.phase === 'evaluated', 'Evaluation did not complete.');
  if (evaluated.phase !== 'evaluated') throw new Error('not evaluated');
  expect(evaluated.evidence.outcome).toBe('pass');
  // The evaluation hands the conversation back to the Tutor: that turn (the second of the session) is queued after the evidence is readable, and a call that is still being made has
  // no cost yet and is read as «non noto». The costs are read once both turns have settled, the server-side fact the totals depend on.
  await eventually(
    async () => (await database.pool.query<{ done: number; open: number }>(
      `SELECT count(*) FILTER (WHERE t.status = 'completed')::int AS done, count(*) FILTER (WHERE t.status IN ('accepted', 'running') OR a.status = 'sending')::int AS open
         FROM tutor_turns t LEFT JOIN provider_attempts a ON a.tutor_turn_id = t.id WHERE t.session_id = $1`, [administeredExercise.sessionId])).rows[0]!,
    (turns) => turns.done >= 2 && turns.open === 0, 'The Tutor turns of the session did not settle.');
  return { ...administeredExercise, evidenceId: evaluated.evidence.evidenceId, itemId: evaluated.item!.itemId };
}

type Breakdown = {
  calls: number; byProvenance: Record<string, number>; knownTotalUsd: number | null; subscriptionEquivalentUsd: number | null; callsWithoutKnownCost: number;
  tokens: { callsReporting: number; input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null };
};
type Role = Breakdown & { role: string; models: { model: string | null; piAiVersion: string | null; accessMode: string | null; calls: number }[] };
type Group = Breakdown & { roles: Role[]; callList: { callId: string; role: string; provenance: string; usd: number | null; status: string }[] };
type Costs = { sessions: (Group & { sessionId: string })[]; outsideSessions: Group };

async function costsOf(id: string): Promise<Costs> {
  const response = await authenticatedFetch(`${environment.baseUrl}/api/projects/${id}/costs`);
  expect(response.status).toBe(200);
  return await response.json() as Costs;
}
const roleOf = (group: Group, role: string) => group.roles.find((entry) => entry.role === role)!;

describe('I09: costs per session and role with their provenance — reported amounts, estimates, equivalent consumption, calls without a known cost', () => {
  /** A copy of an attempt of the Tutor turn, with the outcome, the provenance and the amount to read: what the worker writes when a call settles that way. */
  async function tutorAttemptCopy(templateId: string, number: number, columns: { status: string; provenance: string | null; usd: number | null; tokens: object | null }): Promise<string> {
    const id = crypto.randomUUID();
    const connection = await database.pool.connect();
    try {
      await connection.query('CREATE TEMP TABLE sibling_attempt AS SELECT * FROM provider_attempts WHERE id = $1', [templateId]);
      await connection.query(
        `UPDATE sibling_attempt SET id = $1::uuid, attempt_number = $2, status = $3, attempt_class = CASE WHEN $3 = 'sending' THEN NULL ELSE $3 END, cost_provenance = $4, cost_usd = $5, token_usage = $6::jsonb,
           catalog_estimate_usd = NULL, provider_reported_usd = NULL, raw_output = NULL`,
        [id, number, columns.status, columns.provenance, columns.usd, columns.tokens === null ? null : JSON.stringify(columns.tokens)]);
      await connection.query('INSERT INTO provider_attempts SELECT * FROM sibling_attempt');
      await connection.query('DROP TABLE sibling_attempt');
    } finally {
      connection.release();
    }
    return id;
  }

  it('reads the amount the provider communicated, keeps the cache tokens apart, and counts every other call as without a known cost, per role and per session', async () => {
    const { id, sessionId } = await evaluatedPass('Costi con importo comunicato');
    const costs = await costsOf(id);
    const session = costs.sessions.find((entry) => entry.sessionId === sessionId)!;
    const tutor = roleOf(session, 'tutor');
    expect(tutor.calls).toBeGreaterThan(0);
    // Every Tutor call returned usage with an amount: provider-reported, tokens split into input, output and cache read, nothing returned for the cache write.
    expect(tutor.byProvenance).toEqual({ provider_reported: tutor.calls, catalog_estimate: 0, subscription_equivalent: 0, not_executed: 0, unavailable: 0, unknown: 0 });
    expect(tutor.knownTotalUsd).toBeCloseTo(tutor.calls * 0.0125, 10);
    expect(tutor.tokens).toEqual({ callsReporting: tutor.calls, input: tutor.calls * 700, output: tutor.calls * 100, cacheRead: tutor.calls * 300, cacheWrite: null });
    expect(tutor.callsWithoutKnownCost).toBe(0);
    expect(tutor.models).toEqual([expect.objectContaining({ model: 'tutor', accessMode: 'local', calls: tutor.calls, piAiVersion: expect.stringMatching(/\d/) })]);

    // The session total is the sum of its roles, and a role whose calls all lack a cost has no total at all, not zero.
    expect(session.calls).toBe(session.roles.reduce((sum, entry) => sum + entry.calls, 0));
    expect(session.knownTotalUsd).toBeCloseTo(session.roles.reduce((sum, entry) => sum + (entry.knownTotalUsd ?? 0), 0), 10);
    expect(session.callsWithoutKnownCost).toBe(session.roles.reduce((sum, entry) => sum + entry.callsWithoutKnownCost, 0));
    for (const role of session.roles) {
      expect(Object.values(role.byProvenance).reduce((sum, count) => sum + count, 0)).toBe(role.calls);
      if ((role.byProvenance.provider_reported ?? 0) + (role.byProvenance.catalog_estimate ?? 0) + (role.byProvenance.not_executed ?? 0) === 0) expect(role.knownTotalUsd).toBeNull();
    }

    // Outside the sessions: the Solver returned tokens and no price (local model: «non disponibile»); the other roles returned no usage (not known).
    const outside = costs.outsideSessions;
    const solver = roleOf(outside, 'solver');
    expect(solver.byProvenance.unavailable).toBe(solver.calls);
    expect(solver.knownTotalUsd).toBeNull();
    expect(solver.tokens).toMatchObject({ input: solver.calls * 200, output: solver.calls * 20, cacheRead: null, cacheWrite: null });
    const generator = roleOf(outside, 'exercise_generator');
    expect(generator.byProvenance.unknown).toBe(generator.calls);
    expect(generator.tokens).toEqual({ callsReporting: 0, input: null, output: null, cacheRead: null, cacheWrite: null });
    expect(outside.callsWithoutKnownCost).toBe(outside.roles.reduce((sum, entry) => sum + (entry.byProvenance.unknown ?? 0) + (entry.byProvenance.unavailable ?? 0), 0));
    expect(outside.knownTotalUsd).toBeNull();
    // Every call is also listed once with the same provenance.
    expect(session.callList).toHaveLength(session.calls);
    expect(new Set(session.callList.map((call) => call.callId)).size).toBe(session.calls);
  }, 400_000);

  it('with no known cost in a whole session, shows «unknown» for the session and the Tutor, not zero', async () => {
    const { id, sessionId } = await evaluatedPass('Costi', ` ${unpriced}`);
    const session = (await costsOf(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    const tutor = roleOf(session, 'tutor');
    expect(tutor.calls).toBeGreaterThan(0);
    const calls = session.roles.reduce((sum, entry) => sum + entry.calls, 0);
    // Each call is counted under exactly one provenance.
    for (const role of session.roles) expect(Object.values(role.byProvenance).reduce((sum, count) => sum + count, 0)).toBe(role.calls);
    expect(session.callsWithoutKnownCost).toBe(calls);
    expect(session.knownTotalUsd).toBeNull();
    expect(tutor.knownTotalUsd).toBeNull();
  }, 400_000);

  it('keeps estimates, equivalent consumption, calls never executed and calls with no known cost apart in the same role', async () => {
    const { id, sessionId } = await evaluatedPass('Costi con provenienze miste');
    // The Tutor returns to the conversation after the evaluation: its calls are in the count once it is no longer responding.
    await eventually(() => client.getProject(id), (snapshot) => snapshot.conversation?.status !== 'responding', 'The Tutor was still responding.');
    const before = roleOf((await costsOf(id)).sessions.find((entry) => entry.sessionId === sessionId)!, 'tutor');
    const template = (await database.pool.query<{ id: string }>(
      `SELECT a.id FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id WHERE t.session_id = $1 ORDER BY a.started_at LIMIT 1`, [sessionId])).rows[0]!.id;
    // The outcomes of §Costi, one each: a catalogue estimate, a subscription, a rejected request, a failed call that returned tokens, one that returned nothing, an
    // uncertain one and one whose outcome was never settled (no provenance recorded).
    await tutorAttemptCopy(template, 101, { status: 'received', provenance: 'catalog_estimate', usd: 0.05, tokens: { input: 1_000, output: 100, cacheRead: 200, cacheWrite: 40 } });
    await tutorAttemptCopy(template, 102, { status: 'received', provenance: 'subscription_equivalent', usd: 0.2, tokens: { input: 500, output: 50 } });
    await tutorAttemptCopy(template, 103, { status: 'rejected', provenance: 'not_executed', usd: 0, tokens: null });
    await tutorAttemptCopy(template, 104, { status: 'failed', provenance: 'catalog_estimate', usd: 0.004, tokens: { input: 80, output: 0 } });
    await tutorAttemptCopy(template, 105, { status: 'failed', provenance: 'unknown', usd: null, tokens: null });
    await tutorAttemptCopy(template, 106, { status: 'uncertain', provenance: 'unknown', usd: null, tokens: null });
    await tutorAttemptCopy(template, 107, { status: 'sending', provenance: null, usd: null, tokens: null });

    // A continuity summary of the session: one attempt that reached the provider and settled, one that never left (no model to call): only the first is a call.
    const summaryAttempt = (number: number, outcome: string, provenance: string | null) => database.pool.query(
      `INSERT INTO context_summary_attempts (id, account_id, project_id, session_id, kind, attempt_number, model_config_id, outcome, started_at, token_usage, cost_usd, cost_provenance)
       SELECT $1, t.account_id, t.project_id, t.session_id, 'continuity', $2, a.model_config_id, $3, now(), $5::jsonb, $6, $4
       FROM provider_attempts a JOIN tutor_turns t ON t.id = a.tutor_turn_id WHERE a.id = $7`,
      [crypto.randomUUID(), number, outcome, provenance, provenance === null ? null : JSON.stringify({ input: 60, output: 6 }), provenance === null ? null : 0.01, template]);
    await summaryAttempt(1, 'stored', 'catalog_estimate');
    await summaryAttempt(2, 'unavailable', null);

    const session = (await costsOf(id)).sessions.find((entry) => entry.sessionId === sessionId)!;
    const summary = roleOf(session, 'continuity_summary');
    expect(summary).toMatchObject({ calls: 1, byProvenance: expect.objectContaining({ catalog_estimate: 1 }), tokens: expect.objectContaining({ input: 60, output: 6 }) });
    expect(summary.knownTotalUsd).toBeCloseTo(0.01, 10);
    const tutor = roleOf(session, 'tutor');
    expect(tutor.calls).toBe(before.calls + 7);
    expect(tutor.byProvenance).toEqual({ provider_reported: before.calls, catalog_estimate: 2, subscription_equivalent: 1, not_executed: 1, unavailable: 0, unknown: 3 });
    // The known total adds the communicated amounts and the estimates; the subscription is an equivalent, not part of it; the unknown ones are only counted.
    expect(tutor.knownTotalUsd).toBeCloseTo(before.calls * 0.0125 + 0.05 + 0.004, 10);
    expect(tutor.subscriptionEquivalentUsd).toBeCloseTo(0.2, 10);
    expect(tutor.callsWithoutKnownCost).toBe(3);
    expect(session.callsWithoutKnownCost).toBe(3 + (session.roles.filter((entry) => entry.role !== 'tutor').reduce((sum, entry) => sum + entry.callsWithoutKnownCost, 0)));
    // Cache tokens stay apart; a failed call keeps the tokens it returned.
    expect(tutor.tokens).toEqual({
      callsReporting: before.calls + 3, input: before.calls * 700 + 1_000 + 500 + 80, output: before.calls * 100 + 100 + 50 + 0, cacheRead: before.calls * 300 + 200, cacheWrite: 40,
    });
    const listed = Object.fromEntries(session.callList.filter((call) => call.status !== 'received' || call.provenance !== 'provider_reported').map((call) => [`${call.status}:${call.provenance}:${call.usd}`, true]));
    expect(Object.keys(listed).sort()).toEqual([
      'failed:catalog_estimate:0.004', 'failed:unknown:null', 'received:catalog_estimate:0.01', 'received:catalog_estimate:0.05', 'received:subscription_equivalent:0.2', 'rejected:not_executed:0', 'sending:unknown:null', 'uncertain:unknown:null',
    ]);
  }, 400_000);

  it('is read only by the owner, and the costs of an erased session leave with it', async () => {
    const { id, sessionId } = await evaluatedPass('Costi privati e cancellati');
    expect((await costsOf(id)).sessions.some((entry) => entry.sessionId === sessionId)).toBe(true);
    const other = await client.createAccount({ email: 'i09-costs-other@example.test', password: 'a-long-i09-costs-other-password', birthYear: 1991 });
    const login = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: other.email, password: 'a-long-i09-costs-other-password' }) });
    const foreign = { cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
    expect([403, 404]).toContain((await fetch(`${environment.baseUrl}/api/projects/${id}/costs`, { headers: foreign })).status);
    expect((await fetch(`${environment.baseUrl}/api/projects/${id}/costs`)).status).toBe(401);

    expect(await environment.runCli(['erase', '--session', sessionId])).toBe('Session erased.');
    const after = await costsOf(id);
    expect(after.sessions.some((entry) => entry.sessionId === sessionId)).toBe(false);
    expect((await database.pool.query('SELECT count(*)::int AS n FROM context_summary_attempts WHERE session_id = $1', [sessionId])).rows[0]!.n).toBe(0);
  }, 400_000);
});

describe('FIXI09: the cost of the summaries', () => {
  /** A session on «joins» of a new unpriced project, with no exercise asked of the Tutor. */
  async function studySession(topic: string): Promise<{ projectId: string; sessionId: string }> {
    const project = await client.createProject({ commandId: newCommandId(), topic, goal: { expectedKnowledge: `Join ${unpriced}`, expectedCapabilities: 'Scrivere query' } });
    await expect.poll(async () => (await client.getProject(project.projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(project.projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(project.projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(project.projectId)).roadmap?.status, { timeout: 120_000 }).toBe('proposed');
    await client.approveRoadmap(project.projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(project.projectId)).roadmap!.version });
    const activation = await client.activateSession(project.projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    return { projectId: project.projectId, sessionId: activation.refs.sessionId! };
  }

  async function say(projectId: string, sessionId: string, text: string): Promise<void> {
    const count = async () => (await client.getProject(projectId)).conversation?.entries?.length ?? 0;
    const before = await count();
    await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text });
    await expect.poll(count, { timeout: 120_000 }).toBeGreaterThanOrEqual(before + 2);
  }

  /** A session with `turns` learner messages, each answered. */
  async function conversation(topic: string, turns: number) {
    const { projectId, sessionId } = await studySession(topic);
    for (let index = 1; index <= turns; index += 1) await say(projectId, sessionId, `Messaggio ${index} di ${topic}`);
    return { projectId, sessionId };
  }

  const ensure = (pool: Pool, projectId: string, sessionId: string | null, kind: 'compaction' | 'chat' = 'compaction'): Promise<SummaryResult> => ensureSummary({
    pool, vault: new CredentialVault(pool), now: () => new Date(), kind, accountId, projectId, sessionId, compactionThreshold: 2,
  });
  const attemptsOf = async (projectId: string) => (await database.pool.query<{ outcome: string; kind: string; session_id: string | null; cost_provenance: string | null; cost_usd: string | null; token_usage: { input?: number } | null }>(
    'SELECT outcome, kind, session_id, cost_provenance, cost_usd::text, token_usage FROM context_summary_attempts WHERE project_id=$1 ORDER BY started_at, attempt_number', [projectId])).rows;

  it('P2-1: a summary whose session was erased while the provider answered is discarded, without an error and without leaving an attempt', async () => {
    const { projectId, sessionId } = await conversation('Erase durante il riassunto', 2);
    hold = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
    const { arrived, release } = hold;
    const running = ensure(database.pool, projectId, sessionId);
    await arrived.promise;
    await eraseTargetedObject(database.pool, { objectType: 'session', objectId: sessionId, now: new Date() });
    release.resolve();
    // The attempt would name a session that no longer exists: it is not recorded, and nothing fails.
    await expect(running).resolves.toEqual(expect.objectContaining({ outcome: 'discarded' }));
    expect(await attemptsOf(projectId)).toEqual([]);
  }, 300_000);

  it('P2-2 and the fact of P2-4: a rejected summary is read as not executed, the tokens a cut stream returned are kept, and every attempt with a cost publishes costs_updated', async () => {
    const { projectId, sessionId } = await conversation('Errori del riassunto', 2);
    summaryMode = 'rate_limited';
    try {
      expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('failed');
    } finally { summaryMode = 'ok'; }
    const rejected = await attemptsOf(projectId);
    expect(rejected).toEqual([expect.objectContaining({ outcome: 'failed', kind: 'compaction', session_id: sessionId, cost_provenance: 'not_executed' })]);
    expect(Number(rejected[0]!.cost_usd)).toBe(0);
    const afterRejection = (await costsOf(projectId)).sessions.find((entry) => entry.sessionId === sessionId)!;
    const summaryRole = roleOf(afterRejection, 'continuity_summary');
    expect(summaryRole.byProvenance.not_executed).toBe(1);
    expect(summaryRole.callsWithoutKnownCost).toBe(0);
    expect(afterRejection.callList.filter((call) => call.role === 'continuity_summary')).toEqual([expect.objectContaining({ status: 'rejected', provenance: 'not_executed', usd: 0 })]);

    summaryMode = 'cut_after_usage';
    try {
      expect((await ensure(database.pool, projectId, sessionId)).outcome).toBe('failed');
    } finally { summaryMode = 'ok'; }
    const cut = (await attemptsOf(projectId)).slice(1);
    expect(cut.length).toBeGreaterThan(0);
    for (const attempt of cut) expect(attempt).toEqual(expect.objectContaining({ outcome: 'failed', token_usage: expect.objectContaining({ input: 500 }) }));
    const tokens = roleOf((await costsOf(projectId)).sessions.find((entry) => entry.sessionId === sessionId)!, 'continuity_summary').tokens;
    expect(tokens.callsReporting).toBe(cut.length);
    expect(tokens.input).toBe(500 * cut.length);

    // Every attempt with a cost to read told the open tabs, on the session it belongs to.
    const facts = (await database.pool.query<{ data: { sessionId: string | null }; session_id: string | null }>("SELECT data, session_id FROM project_events WHERE project_id = $1 AND event_type = 'costs_updated' ORDER BY seq", [projectId])).rows;
    expect(facts).toHaveLength(1 + cut.length);
    for (const fact of facts) expect(fact).toEqual({ data: { sessionId }, session_id: sessionId });
  }, 300_000);

  it('P2-3: the attempts recorded before the session was kept are neither costs outside the sessions nor read at all, while the chat summaries of the project still are', async () => {
    const { projectId } = await conversation('Riassunti storici', 2);
    const config = (await database.pool.query<{ model_config_id: string }>("SELECT model_config_id FROM model_configurations WHERE role = 'continuity_summary' LIMIT 1")).rows[0]!.model_config_id;
    const legacy = async (kind: 'continuity' | 'compaction' | 'chat') => database.pool.query(
      `INSERT INTO context_summary_attempts (id, account_id, project_id, kind, attempt_number, model_config_id, outcome, started_at, duration_ms, token_usage, cost_usd, cost_provenance)
       VALUES ($1, $2, $3, $4, 1, $5, 'stored', now(), 10, '{"input":10}'::jsonb, 0.5, 'provider_reported')`, [crypto.randomUUID(), accountId, projectId, kind, config]);
    await legacy('continuity');
    await legacy('compaction');
    await legacy('chat');
    const read = await costsOf(projectId);
    expect(read.outsideSessions.callList.filter((call) => call.role === 'continuity_summary')).toHaveLength(1);
    expect(read.sessions.flatMap((entry) => entry.callList).filter((call) => call.role === 'continuity_summary')).toEqual([]);
  }, 300_000);
});

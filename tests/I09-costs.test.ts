import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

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

describe('I09: costs per session and role with their provenance — reported amounts, estimates, equivalent consumption, calls without a known cost', () => {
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
        // The Tutor communicates its amount and its cache tokens; the Solver only its tokens; every other role returns no usage at all.
        const usage = input.model === 'tutor'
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

    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i09-costs@example.test', password: 'a-long-i09-costs-password', birthYear: 1990 });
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

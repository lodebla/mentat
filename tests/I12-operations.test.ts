// I12: who reads the operations diagnostics, how they read a history (inserted by SQL as the product wrote it, also before this ticket: a Tutor stop without a
// code, an interrupted worker execution, a roadmap failure with a free-text reason), and the Tutor repetition after a connection that fell before any response.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TesterOperationsView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const FREE_TEXT = 'Il provider ha risposto con un testo libero i12';
/** Tutor requests the provider drops (socket closed after the request, before any response byte); the others get an `ask`. */
let tutorDrops = 0;
const provider = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    if (tutorDrops > 0) { tutorDrops -= 1; request.socket.destroy(); return; }
    const chunk = (delta: object, finish: string | null) => `data: ${JSON.stringify({ id: 'i12o', object: 'chat.completion.chunk', created: 1, model: 'tutor', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(chunk({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'ask', arguments: JSON.stringify({ conceptId: 'joins', intent: 'Ragionare', presentation: { message: 'Che cosa unisce una join?' }, response: { kind: 'free_text' } }) } }] }, null));
    response.write(chunk({}, 'tool_calls'));
    response.end('data: [DONE]\n\n');
  });
});

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let accountId = '';
let modelConfigId = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};

const operationsUrl = (projectId: string) => `${environment.baseUrl}/api/projects/${projectId}/tester/operations`;
const status = async (projectId: string, sessionCookie: string) => (await fetch(operationsUrl(projectId), sessionCookie ? { headers: { cookie: sessionCookie } } : {})).status;

async function login(identifier: string, password: string): Promise<string> {
  const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
}

describe('I12: operations diagnostics, access and history before I12', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i12-ops@example.test', password: 'a-long-i12-ops-password', birthYear: 1990 });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    modelConfigId = (await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'tutor', endpointCredentialId, apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    accountId = (await client.listAccounts()).find((account) => account.email === 'i12-ops@example.test')!.accountId;
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider.listening) { provider.closeAllConnections(); const closed = once(provider, 'close'); provider.close(); await closed; }
  }, 60_000);

  it('is read only by the owner with the tester view enabled and on, never by another account or the administrator', async () => {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Accesso alla diagnostica', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    expect(await status(projectId, '')).toBe(401);
    expect(await status(projectId, cookie)).toBe(403);
    await client.updateAccount(accountId, { testerViewEnabled: true });
    expect(await status(projectId, cookie)).toBe(403);
    await client.setTesterView({ active: true });
    expect(await status(projectId, cookie)).toBe(200);

    // Another learner: the administrator with the view on reads nothing of theirs, and the learner without the view reads nothing either.
    await client.createAccount({ email: 'i12-ops-other@example.test', password: 'a-long-i12-ops-other-password', birthYear: 1991 });
    const otherCookie = await login('i12-ops-other@example.test', 'a-long-i12-ops-other-password');
    const other = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), cookie: otherCookie } }) });
    const { projectId: otherProjectId } = await other.createProject({ commandId: newCommandId(), topic: 'Progetto di un altro', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    expect(await status(otherProjectId, cookie)).toBe(404);
    expect(await status(otherProjectId, otherCookie)).toBe(403);
    expect(await status(projectId, otherCookie)).toBe(403);
    expect(await status('not-a-project', cookie)).toBe(404);
  }, 120_000);

  it('repeats once a Tutor invocation whose connection fell before any response, and shows it as uncertain', async () => {
    await client.updateAccount(accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Connessione caduta', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const sessionId = (await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' })).refs.sessionId!;
    tutorDrops = 1;
    const receipt = await client.sendTutorMessage(projectId, { commandId: newCommandId(), sessionId, expectedActivationVersion: 1, text: 'Come funziona una join?' });
    const turnId = receipt.refs.turnId!;
    await expect.poll(async () => (await client.getProject(projectId)).conversation?.entries.filter((entry) => entry.author === 'tutor').length ?? 0, { timeout: 60_000 }).toBe(1);
    const attempts = await database.pool.query<{ attempt_class: string; cause: string | null }>('SELECT attempt_class, cause FROM provider_attempts WHERE tutor_turn_id = $1 ORDER BY attempt_number', [turnId]);
    expect(attempts.rows).toEqual([{ attempt_class: 'uncertain', cause: 'provider_fault' }, { attempt_class: 'received', cause: null }]);
    const view = await client.getTesterOperations(projectId);
    expect(view.longestTutorStreak).toBe(1);
    expect(view.jobs.find(({ workId }) => workId === turnId)).toMatchObject({ type: 'tutor_turn', attempt: 2, outcome: 'completed', interruptionReason: null });
    expect(view.turns.find((turn) => turn.turnId === turnId)).toMatchObject({ status: 'completed', corrections: [] });
  }, 120_000);

  it('reads a history inserted by SQL, also from before I12, without inventing its facts and without copying any text', async () => {
    await client.updateAccount(accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Storico precedente', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 90_000 }).toBe('ready');
    const empty = await client.getTesterOperations(projectId);
    expect(empty.longestTutorStreak).toBeNull();
    // No observation is never a zero (the creation of the project has waited in the queue, for 0 ms on the test clock).
    for (const latency of empty.latencies) {
      expect(latency.median === null && latency.p95 === null).toBe(latency.sampleSize === 0);
      if (latency.phase !== 'queue_wait') expect(latency.sampleSize).toBe(0);
    }
    const queuedBefore = empty.latencies.find(({ phase }) => phase === 'queue_wait')!.sampleSize;
    expect(empty.latencies.map(({ phase }) => phase)).toEqual(['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait']);
    expect(empty).toMatchObject({ providerRejections: { rateLimited: 0, quota: 0 }, administrations: [], turns: [], artifactChecks: [], artifactGenerations: [], technicalProblems: [] });

    const t0 = new Date('2026-10-01T10:00:00.000Z');
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1_000);
    const pool = database.pool;
    const sessionId = randomUUID();
    await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4)`, [sessionId, accountId, projectId, t0]);
    const turn = async (start: number, stoppedByLearner = false) => {
      const turnId = randomUUID();
      await pool.query(`INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at, stopped_by_learner) VALUES ($1, $2, $3, $4, 1, 'failed', $5, $6, $7)`,
        [turnId, sessionId, projectId, accountId, at(start), at(start + 5), stoppedByLearner]);
      return turnId;
    };
    const tutorAttempt = (turnId: string, number: number, start: number, values: { attemptClass: string; cause?: string; validation?: string; rejection?: string; unavailability?: string; status?: number; firstTokenMs?: number; stopReason?: string }) => pool.query(
      `INSERT INTO provider_attempts (id, tutor_turn_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, cause, validation, rejection_reason, unavailability, provider_status, first_token_ms, stop_reason, started_at, completed_at, cost_provenance)
       VALUES ($1, $2, $2, $2, $3, 'tutor', $4, $5, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'unknown')`,
      [randomUUID(), turnId, modelConfigId, number, values.attemptClass, values.cause ?? null, values.validation ?? null, values.rejection ?? null, values.unavailability ?? null, values.status ?? null,
        values.firstTokenMs ?? null, values.stopReason ?? null, at(start), at(start + 2)]);
    // Silence ceiling, coded: its text was cleared by the technical retention, the code stays.
    const silentTurn = await turn(0);
    await tutorAttempt(silentTurn, 1, 1, { attemptClass: 'received', validation: 'refused', rejection: 'invalid_arguments', firstTokenMs: 400 });
    await tutorAttempt(silentTurn, 2, 2, { attemptClass: 'failed', cause: 'stopped', stopReason: 'silence' });
    const emptyTurn = await turn(6);
    await tutorAttempt(emptyTurn, 1, 6, { attemptClass: 'failed', cause: 'stopped', stopReason: 'no_content' });
    const tooLong = await turn(12);
    await tutorAttempt(tooLong, 1, 12, { attemptClass: 'failed', cause: 'stopped', stopReason: 'total_duration' });
    // A cancellation is no silence; nor is a stop written before I12, which has no code.
    const cancelledTurn = await turn(20);
    await tutorAttempt(cancelledTurn, 1, 20, { attemptClass: 'failed', cause: 'stopped', stopReason: 'cancelled' });
    const legacyTurn = await turn(40);
    await tutorAttempt(legacyTurn, 1, 40, { attemptClass: 'failed', cause: 'stopped' });
    // A turn closed by the correction limit, after a frequency refusal that was never executed.
    const refusedTurn = await turn(60);
    await tutorAttempt(refusedTurn, 1, 60, { attemptClass: 'rejected', unavailability: 'provider_busy', status: 429 });
    for (const number of [2, 3, 4]) await tutorAttempt(refusedTurn, number, 60, { attemptClass: 'received', validation: 'refused', rejection: 'next_without_request' });
    const stoppedTurn = await turn(100, true);
    await tutorAttempt(stoppedTurn, 1, 100, { attemptClass: 'failed', cause: 'stopped', stopReason: 'cancelled' });

    // A roadmap generation that failed with a free-text reason over two executions: the first died without an end (then interrupted), the second ran a new cycle.
    const roadmapWork = randomUUID();
    const work = (id: string, type: string, status: string, accepted: number, completed: number, outcome: object) => pool.query(
      `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at, outcome) VALUES ($1, $2, $3, $4, $5, $6, 1, $7, $8, $9::jsonb)`,
      [id, accountId, randomUUID(), projectId, type, status, at(accepted), at(completed), JSON.stringify(outcome)]);
    await work(roadmapWork, 'generate_roadmap', 'failed', 200, 230, { status: 'failed', reason: FREE_TEXT });
    const execution = (workId: string, type: string, queued: number, claimed: number, started: number, completed: number | null, outcome: string | null) => pool.query(
      `INSERT INTO worker_executions (id, job_id, work_id, project_id, account_id, work_type, priority, backend_pid, backend_started_at, queued_at, claimed_at, started_at, completed_at, outcome)
       VALUES ($1, $2, $3, $4, $5, $6, 1, 1, $7, $7, $8, $9, $10, $11)`, [randomUUID(), randomUUID(), workId, projectId, accountId, type, at(queued), at(claimed), at(started), completed === null ? null : at(completed), outcome]);
    await execution(roadmapWork, 'generate_roadmap', 200, 201, 203, null, 'interrupted');
    await execution(roadmapWork, 'generate_roadmap', 215, 220, 221, 229, 'failed');
    const firstCycle = randomUUID();
    const secondCycle = randomUUID();
    await pool.query(`INSERT INTO roadmap_generation_runs (work_id, project_id, context, performance_version, roadmap_version, max_restarts, cycle, cycle_id, started_at, completed_at)
      VALUES ($1, $2, '{}'::jsonb, 1, 1, 1, 1, $3, $4, $5)`, [roadmapWork, projectId, secondCycle, at(201), at(229)]);
    const roadmapAttempt = (number: number, cycleId: string, start: number, attemptClass: string, extra: { unavailability?: string; status?: number } = {}) => pool.query(
      `INSERT INTO provider_attempts (id, roadmap_generation_work_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, cause, unavailability, provider_status, started_at, completed_at, cost_provenance)
       VALUES ($1, $2, $2, $3, $4, 'roadmap_generator', $5, $6, $6, $7, $8, $9, $10, $10, 'unknown')`,
      [randomUUID(), roadmapWork, cycleId, modelConfigId, number, attemptClass, attemptClass === 'failed' ? 'provider_fault' : null, extra.unavailability ?? null, extra.status ?? null, at(start)]);
    await roadmapAttempt(1, firstCycle, 204, 'failed');
    await roadmapAttempt(2, secondCycle, 221, 'rejected', { unavailability: 'provider_busy', status: 429 });
    await roadmapAttempt(3, secondCycle, 222, 'failed');
    await roadmapAttempt(4, secondCycle, 223, 'failed');

    // An open answer evaluated in 12 s, and a pool preparation of 20 s.
    const exerciseId = randomUUID();
    const evaluationWork = randomUUID();
    const runId = randomUUID();
    await pool.query(`INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at) VALUES ($1, $2, $3, $4::jsonb, 't1', 1, $5)`,
      [exerciseId, accountId, projectId, JSON.stringify({ itemId: randomUUID(), type: 'open_short' }), at(290)]);
    await work(evaluationWork, 'evaluate_exercise', 'completed', 300, 312, { status: 'completed' });
    await pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $5)`,
      [runId, exerciseId, evaluationWork, at(300), at(312)]);
    await pool.query(`INSERT INTO provider_attempts (id, evaluation_run_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, validation, started_at, completed_at, cost_provenance)
      VALUES ($1, $2, $3, $2, $4, 'reviewer', 1, 'received', 'received', 'accepted', $5, $6, 'unknown')`, [randomUUID(), runId, evaluationWork, modelConfigId, at(301), at(311)]);
    await work(randomUUID(), 'prepare_exercise', 'completed', 400, 420, { status: 'completed' });

    const view: TesterOperationsView = await client.getTesterOperations(projectId);
    expect(view.technicalProblems.filter(({ kind }) => kind === 'silence_cap')).toEqual([{ kind: 'silence_cap', occurredAt: at(4).toISOString(), workId: silentTurn, reason: 'tutor' }]);
    expect(view.technicalProblems.filter(({ kind }) => kind === 'no_content' || kind === 'total_duration')).toEqual([
      { kind: 'total_duration', occurredAt: at(14).toISOString(), workId: tooLong, reason: 'tutor' },
      { kind: 'no_content', occurredAt: at(8).toISOString(), workId: emptyTurn, reason: 'tutor' },
    ]);
    expect(view.technicalProblems.find(({ kind }) => kind === 'roadmap_error')).toEqual({ kind: 'roadmap_error', occurredAt: at(230).toISOString(), workId: roadmapWork, reason: 'technical_error' });
    expect(view.technicalProblems.filter(({ kind }) => kind === 'roadmap_restart')).toEqual([{ kind: 'roadmap_restart', occurredAt: at(221).toISOString(), workId: roadmapWork, reason: null }]);
    expect(view.turns.find(({ turnId }) => turnId === silentTurn)).toMatchObject({ corrections: [{ reason: 'invalid_arguments', modelConfigId }], continuitySummaryMissing: false });
    const job = (workId: string) => view.jobs.filter((entry) => entry.workId === workId);
    expect(job(silentTurn)).toMatchObject([{ type: 'tutor_turn', attempt: 2, outcome: 'failed', interruptionReason: 'silence' }]);
    expect(job(cancelledTurn)).toMatchObject([{ attempt: 1, interruptionReason: 'cancelled' }]);
    expect(job(legacyTurn)).toMatchObject([{ attempt: 1, interruptionReason: 'stopped' }]);
    expect(job(refusedTurn)).toMatchObject([{ attempt: 3, interruptionReason: 'next_without_request' }]);
    expect(job(stoppedTurn)).toMatchObject([{ interruptionReason: 'stopped_by_learner' }]);
    // Most recent first: the second execution, which sent two invocations (the refused one was never executed), then the first, which sent one.
    expect(job(roadmapWork)).toMatchObject([
      { type: 'roadmap_generation', slot: 'interactive', priority: 1, attempt: 2, startedAt: at(220).toISOString(), finishedAt: at(229).toISOString(), outcome: 'failed', interruptionReason: 'technical_error' },
      { attempt: 1, startedAt: at(201).toISOString(), finishedAt: null, outcome: 'interrupted', interruptionReason: 'worker_restarted' },
    ]);
    expect(view.providerRejections).toEqual({ rateLimited: 2, quota: 0 });
    expect(view.administrations).toEqual([{ exerciseId, cycles: [expect.objectContaining({ cycleId: runId, status: 'evaluated', invocations: [expect.objectContaining({ role: 'reviewer', status: 'received' })] })] }]);
    const latency = (phase: string) => view.latencies.find((entry) => entry.phase === phase);
    expect(latency('tutor_first_token')).toEqual({ phase: 'tutor_first_token', median: 1_400, p95: 1_400, sampleSize: 1 });
    expect(latency('tutor_turn_end')).toEqual({ phase: 'tutor_turn_end', median: 5_000, p95: 5_000, sampleSize: 7 });
    expect(latency('evaluation_wait')).toEqual({ phase: 'evaluation_wait', median: 12_000, p95: 12_000, sampleSize: 1 });
    expect(latency('roadmap_generation')).toEqual({ phase: 'roadmap_generation', median: 30_000, p95: 30_000, sampleSize: 1 });
    expect(latency('pool_generation')).toEqual({ phase: 'pool_generation', median: 20_000, p95: 20_000, sampleSize: 1 });
    // 3 s and 6 s in the queue, next to the creation of the project (0 ms on the test clock).
    expect(latency('queue_wait')).toMatchObject({ p95: 6_000, sampleSize: queuedBefore + 2 });
    expect(JSON.stringify(view)).not.toContain(FREE_TEXT);
  }, 120_000);
});

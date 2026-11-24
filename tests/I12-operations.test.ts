// I12: who reads the operations diagnostics, and how they read a history written before I12. The history rows are inserted by SQL as the product wrote them
// before this ticket (a Tutor stop carried no text, an interrupted worker execution, a roadmap failure with a free-text reason): the view must read them
// without the new fact and without copying any text.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TesterOperationsView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const FREE_TEXT = 'Il provider ha risposto con un testo libero i12';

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
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], 'http://127.0.0.1:9/v1\n');
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    modelConfigId = (await client.configureModel({ role: 'tutor', provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model: 'tutor', endpointCredentialId, apiKeyCredentialId: null, parameters: {} })).modelConfigId;
    accountId = (await client.listAccounts()).find((account) => account.email === 'i12-ops@example.test')!.accountId;
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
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

  it('reads a history written before I12 without inventing its facts and without copying any text', async () => {
    await client.updateAccount(accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Storico precedente', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const empty = await client.getTesterOperations(projectId);
    // No observation is never a zero (the creation of the project may already have waited in the queue).
    for (const latency of empty.latencies) {
      expect(latency.median === null && latency.p95 === null).toBe(latency.sampleSize === 0);
      if (latency.phase !== 'queue_wait') expect(latency.sampleSize).toBe(0);
    }
    expect(empty.latencies.map(({ phase }) => phase)).toEqual(['tutor_first_token', 'tutor_turn_end', 'evaluation_wait', 'roadmap_generation', 'pool_generation', 'queue_wait']);
    expect(empty).toMatchObject({ providerRejections: { rateLimited: 0, quota: 0 }, administrations: [], turns: [], artifactChecks: [], artifactGenerations: [], technicalProblems: [] });

    const sessionId = randomUUID();
    const silentTurn = randomUUID();
    const stoppedTurn = randomUUID();
    const roadmapWork = randomUUID();
    const t0 = new Date('2026-10-01T10:00:00.000Z');
    const at = (seconds: number) => new Date(t0.getTime() + seconds * 1_000);
    const pool = database.pool;
    await pool.query(`INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at) VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4)`, [sessionId, accountId, projectId, t0]);
    for (const [turnId, stopped, start] of [[silentTurn, false, 0], [stoppedTurn, true, 100]] as const) {
      await pool.query(`INSERT INTO tutor_turns (id, session_id, project_id, account_id, activation_version, status, started_at, completed_at, stopped_by_learner) VALUES ($1, $2, $3, $4, 1, 'failed', $5, $6, $7)`,
        [turnId, sessionId, projectId, accountId, at(start), at(start + 5), stopped]);
    }
    const attempt = (turnId: string, number: number, values: { attemptClass: string; cause?: string; validation?: string; rejection?: string; firstTokenMs?: number }, start: number) => pool.query(
      `INSERT INTO provider_attempts (id, tutor_turn_id, work_id, cycle_id, model_config_id, role, attempt_number, status, attempt_class, cause, validation, rejection_reason, first_token_ms, started_at, completed_at, cost_provenance)
       VALUES ($1, $2, $2, $2, $3, 'tutor', $4, $5, $5, $6, $7, $8, $9, $10, $11, 'unknown')`,
      [randomUUID(), turnId, modelConfigId, number, values.attemptClass, values.cause ?? null, values.validation ?? null, values.rejection ?? null, values.firstTokenMs ?? null, at(start), at(start + 2)]);
    // Before I12 a Tutor stop had no text: on a turn the learner did not stop it is the silence ceiling, on a stopped one it is not.
    await attempt(silentTurn, 1, { attemptClass: 'received', validation: 'refused', rejection: 'invalid_arguments', firstTokenMs: 400 }, 0);
    await attempt(silentTurn, 2, { attemptClass: 'failed', cause: 'stopped' }, 1);
    await attempt(stoppedTurn, 1, { attemptClass: 'failed', cause: 'stopped' }, 100);

    // A roadmap generation that failed with a free-text reason, and its worker execution interrupted by a restart.
    await pool.query(`INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, completed_at, outcome)
      VALUES ($1, $2, $3, $4, 'generate_roadmap', 'failed', 1, $5, $6, $7::jsonb)`, [roadmapWork, accountId, randomUUID(), projectId, at(200), at(230), JSON.stringify({ status: 'failed', reason: FREE_TEXT })]);
    await pool.query(`INSERT INTO worker_executions (id, job_id, work_id, project_id, account_id, work_type, priority, backend_pid, backend_started_at, queued_at, claimed_at, started_at, completed_at, outcome)
      VALUES ($1, $2, $3, $4, $5, 'generate_roadmap', 1, 1, $6, $6, $7, $8, $9, 'interrupted')`, [randomUUID(), randomUUID(), roadmapWork, projectId, accountId, at(200), at(201), at(203), at(210)]);

    const view: TesterOperationsView = await client.getTesterOperations(projectId);
    expect(view.technicalProblems.filter(({ kind }) => kind === 'silence_cap')).toEqual([{ kind: 'silence_cap', occurredAt: at(3).toISOString(), workId: silentTurn, reason: 'tutor' }]);
    expect(view.technicalProblems.find(({ kind }) => kind === 'roadmap_error')).toEqual({ kind: 'roadmap_error', occurredAt: at(230).toISOString(), workId: roadmapWork, reason: 'technical_error' });
    expect(view.turns.find(({ turnId }) => turnId === silentTurn)).toMatchObject({ corrections: [{ reason: 'invalid_arguments', modelConfigId }], continuitySummaryMissing: false });
    expect(view.jobs.find(({ workId }) => workId === silentTurn)).toMatchObject({ type: 'tutor_turn', attempt: 2, outcome: 'failed', interruptionReason: 'silence' });
    expect(view.jobs.find(({ workId }) => workId === stoppedTurn)).toMatchObject({ interruptionReason: 'stopped_by_learner' });
    expect(view.jobs.find(({ workId }) => workId === roadmapWork)).toMatchObject({
      type: 'roadmap_generation', slot: 'interactive', priority: 1, attempt: 1, startedAt: at(201).toISOString(), finishedAt: at(210).toISOString(), outcome: 'interrupted', interruptionReason: 'worker_restarted',
    });
    expect(view.latencies.find(({ phase }) => phase === 'tutor_first_token')).toEqual({ phase: 'tutor_first_token', median: 400, p95: 400, sampleSize: 1 });
    expect(view.latencies.find(({ phase }) => phase === 'tutor_turn_end')).toEqual({ phase: 'tutor_turn_end', median: 5_000, p95: 5_000, sampleSize: 2 });
    expect(view.latencies.find(({ phase }) => phase === 'roadmap_generation')).toEqual({ phase: 'roadmap_generation', median: 30_000, p95: 30_000, sampleSize: 1 });
    expect(view.latencies.find(({ phase }) => phase === 'queue_wait')).toMatchObject({ sampleSize: expect.any(Number) });
    expect(JSON.stringify(view)).not.toContain(FREE_TEXT);
  }, 120_000);
});

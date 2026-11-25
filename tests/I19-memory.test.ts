// I19: access to the tester view of memory, and a history from before I19 (no memory snapshots, no Elo prediction, an answer FSRS does not
// count) read without inventing anything.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TesterMemoryView } from '../packages/contract/src/index';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let database: DatabaseConnection;
let client: MentatClient;
let cookie = '';
let accountId = '';

const authenticatedFetch: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  const response = await fetch(input, { ...init, headers });
  const setCookie = response.headers.get('set-cookie');
  if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
  return response;
};
const memoryUrl = (projectId: string) => `${environment.baseUrl}/api/projects/${projectId}/tester/memory`;
const status = async (projectId: string, sessionCookie: string) => (await fetch(memoryUrl(projectId), sessionCookie ? { headers: { cookie: sessionCookie } } : {})).status;

async function login(identifier: string, password: string): Promise<string> {
  const response = await fetch(`${environment.baseUrl}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }) });
  expect(response.status).toBe(200);
  return response.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
}

describe('I19: tester view of memory, access and history before I19', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: false, limits: { fastAnswerSeconds: 20 } });
    database = createDatabase(environment.databaseUrl);
    client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: authenticatedFetch });
    await client.bootstrap({ code: await createBootstrapCode(environment), email: 'i19-memory@example.test', password: 'a-long-i19-memory-password', birthYear: 1990 });
    accountId = (await client.listAccounts()).find((account) => account.email === 'i19-memory@example.test')!.accountId;
  }, 180_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('is read only by the owner with the tester view enabled and on, never by another account or the administrator', async () => {
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Accesso alla memoria', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    expect(await status(projectId, '')).toBe(401);
    expect(await status(projectId, cookie)).toBe(403);
    await client.updateAccount(accountId, { testerViewEnabled: true });
    expect(await status(projectId, cookie)).toBe(403);
    await client.setTesterView({ active: true });
    const empty = await client.getTesterMemory(projectId);
    expect(empty).toMatchObject({ targets: [], administrations: [], administrationsTruncated: false, listLimit: 100 });
    expect(empty.easyComparison).toMatchObject({ fastAnswerSeconds: 20, fastDurationFactor: 0.5, intervals: [], observations: [], excluded: [],
      excludedCounts: { invalid_evidence: 0, after_clarification: 0, not_measured: 0, uncounted_answer_between: 0, no_next_recall: 0, revision_changed: 0, no_comparable_interval: 0 } });

    await client.createAccount({ email: 'i19-memory-other@example.test', password: 'a-long-i19-memory-other-password', birthYear: 1991 });
    const otherCookie = await login('i19-memory-other@example.test', 'a-long-i19-memory-other-password');
    const other = new MentatClient({ baseUrl: environment.baseUrl!, fetch: (input, init = {}) => fetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), cookie: otherCookie } }) });
    const { projectId: otherProjectId } = await other.createProject({ commandId: newCommandId(), topic: 'Progetto di un altro', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    expect(await status(otherProjectId, cookie)).toBe(404);
    expect(await status(otherProjectId, otherCookie)).toBe(403);
    expect(await status(projectId, otherCookie)).toBe(403);
    expect(await status('not-a-project', cookie)).toBe(404);
  }, 120_000);

  it('reads a history without snapshots or predictions: nulls where a source is missing, exclusions declared, no invented memory', async () => {
    await client.updateAccount(accountId, { testerViewEnabled: true });
    await client.setTesterView({ active: true });
    const { projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Storico precedente', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Query' } });
    const t0 = Date.parse('2026-10-01T10:00:00.000Z');
    const at = (seconds: number) => new Date(t0 + seconds * 1000);
    const DAY = 86_400;
    const answer = async (shown: number, answered: number, perceived: string | null, rating: 1 | 3 | null) => {
      const exerciseId = randomUUID();
      const workId = randomUUID();
      const runId = randomUUID();
      const pool = database.pool;
      await pool.query(
        `INSERT INTO exercise_administrations (id, account_id, project_id, item, target_id, target_revision, shown_at, evaluation_status, answer, answered_at, answer_event_id,
           difficulty_status, perceived_difficulty, difficulty_skip_reason, difficulty_reported_at)
         VALUES ($1, $2, $3, $4::jsonb, 't1', '1', $5, 'evaluated', '{"kind":"answer","response":{"s1":"x"}}'::jsonb, $6, gen_random_uuid(), $7, $8, $9, $6)`,
        [exerciseId, accountId, projectId, JSON.stringify({ itemId: `item-${exerciseId}`, version: 1, level: 1 }), at(shown), at(answered),
          perceived ? 'recorded' : 'skipped', perceived, perceived ? null : 'cannot_say'],
      );
      await pool.query(
        `INSERT INTO work_items (id, account_id, command_id, project_id, work_type, status, accepted_seq, accepted_at, exercise_id) VALUES ($1, $2, gen_random_uuid(), $3, 'evaluate_exercise', 'completed', 1, $4, $5)`,
        [workId, accountId, projectId, at(answered), exerciseId],
      );
      await pool.query(`INSERT INTO exercise_evaluation_runs (id, exercise_id, work_id, cycle_number, status, created_at, closed_at) VALUES ($1, $2, $3, 1, 'evaluated', $4, $4)`, [runId, exerciseId, workId, at(answered)]);
      await pool.query(
        `INSERT INTO exercise_evidences (id, exercise_id, evaluation_run_id, account_id, project_id, target_id, target_revision, outcome, criteria, detail, answered_at, engine_version, policy_version, created_at, recall_outcome, fsrs_rating)
         VALUES ($1, $2, $3, $4, $5, 't1', '1', 'pass', '[]'::jsonb, '{}'::jsonb, $6, 'engine-old', 'policy-old', $6, $7, $8)`,
        [randomUUID(), exerciseId, runId, accountId, projectId, at(answered), rating === null ? 'not_measured' : rating === 3 ? 'success' : 'failure', rating],
      );
      return exerciseId;
    };
    const unmeasured = await answer(0, 2, 'easy', null);
    const fastEasy = await answer(10, 15, 'easy', 3);
    const recall = await answer(3 * DAY, 3 * DAY + 600, 'effortful', 1);

    const view: TesterMemoryView = await client.getTesterMemory(projectId);
    expect(view.administrations.map(({ exerciseId }) => exerciseId)).toEqual([recall, fastEasy, unmeasured]);
    expect(view.administrations.find(({ exerciseId }) => exerciseId === fastEasy)).toMatchObject({ responseSeconds: 5, difficulties: { exerciseElo: null, memoryFsrs: null, perceived: 'easy' } });
    expect(view.administrations.find(({ exerciseId }) => exerciseId === recall)!.responseSeconds).toBe(600);
    const comparison = view.easyComparison;
    expect(comparison.observations).toEqual([{
      exerciseId: fastEasy, targetId: 't1', targetRevision: '1', group: 'fast_easy', intervalDays: (3 * DAY + 600 - 15) / DAY, recalled: false, recallExerciseId: recall,
      // An item without an estimated duration: «fast» falls back to the declared seconds, and says so. No policy recorded on this old evidence.
      level: 1, exerciseType: null, policyVersion: null, fastBasis: 'fallback_seconds', fastLimitSeconds: 20,
      // No snapshot in this history: no memory is reconstructed for it.
      basedOn: null,
    }]);
    expect(comparison.intervals).toEqual([{ level: 1, policyVersion: null, days: [2, 4], fastEasy: { n: 1, recalled: 0 }, others: { n: 0, recalled: 0 }, comparable: false, difference: null, smallSample: true }]);
    expect(comparison.excluded).toEqual([
      { exerciseId: recall, targetId: 't1', reason: 'no_next_recall' },
      { exerciseId: unmeasured, targetId: 't1', reason: 'not_measured' },
    ]);
    expect(comparison.excludedCounts).toEqual({ invalid_evidence: 0, after_clarification: 0, not_measured: 1, uncounted_answer_between: 0, no_next_recall: 1, revision_changed: 0, no_comparable_interval: 0 });
    // A read writes nothing.
    expect((await database.pool.query('SELECT count(*)::int AS count FROM memory_snapshots WHERE project_id = $1', [projectId])).rows[0].count).toBe(0);
    expect((await database.pool.query('SELECT count(*)::int AS count FROM target_memory_states WHERE project_id = $1', [projectId])).rows[0].count).toBe(0);
  }, 120_000);
});

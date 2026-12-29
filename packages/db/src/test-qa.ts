import type { Pool, PoolClient } from 'pg';
import {
  TEST_CLOCK_MAX_OFFSET_DAYS, TEST_PROJECT_RESET_REMOVED,
  type AdvanceTestClockRequest, type ResetTestProjectRequest, type TestClock, type TestClockReceipt, type TestProjectResetReceipt, type TestProjectResetRemoved,
  type TestSpend,
} from '@mentat/contract';

const DAY_MS = 86_400_000;

/**
 * I23: the time of an account's learning. The instance clock, moved by the account's test clock offset: only a test account can have
 * one (a database constraint), so every other account, and the instance itself (technical retention, quotas, reminders scheduling,
 * leases, expiries), always read the instance clock. Called wherever the code reads the time on behalf of one account's learning
 * (see `decisions/I23.md` for the list).
 */
export async function accountNow(client: Pick<Pool | PoolClient, 'query'>, accountId: string, instanceNow: Date): Promise<Date> {
  const offset = await client.query<{ days: number }>('SELECT test_clock_offset_days AS days FROM accounts WHERE id = $1 AND is_test', [accountId]);
  const days = offset.rows[0]?.days ?? 0;
  return days === 0 ? instanceNow : new Date(instanceNow.getTime() + days * DAY_MS);
}

export type TestQaRefusal = { kind: 'not_allowed' } | { kind: 'command_id_reused' };

/**
 * Only the owner of a test account, with the tester view enabled and on, may move its clock or reset its projects. The same commandId is
 * serialized first (a transaction lock of its own, taken before any row), so its second use always finds the first one's receipt. The
 * account row is then locked as the command needs: `FOR NO KEY UPDATE` to move the clock, `FOR SHARE` to reset a project, so that a
 * reset never waits on the account behind a learning transaction that holds the project and references the account (deadlock).
 */
async function lockTestAccount(client: PoolClient, accountId: string, commandId: string, mode: 'NO KEY UPDATE' | 'SHARE'): Promise<{ offsetDays: number } | null> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`test_qa:${accountId}:${commandId}`]);
  const account = await client.query<{ is_test: boolean; tester_view_enabled: boolean; tester_view_active: boolean; deactivated_at: Date | null; password_change_required: boolean; days: number }>(
    `SELECT is_test, tester_view_enabled, tester_view_active, deactivated_at, password_change_required, test_clock_offset_days AS days FROM accounts WHERE id = $1 FOR ${mode}`, [accountId]);
  const row = account.rows[0];
  return row?.is_test && row.tester_view_enabled && row.tester_view_active && row.deactivated_at === null && !row.password_change_required ? { offsetDays: row.days } : null;
}

async function earlierReceipt<T>(client: PoolClient, accountId: string, commandId: string, type: string, payload: object): Promise<{ receipt: T } | 'reused' | null> {
  const earlier = await client.query<{ command_type: string; payload: unknown; receipt: T }>(
    'SELECT command_type, payload, receipt FROM test_qa_commands WHERE account_id = $1 AND command_id = $2', [accountId, commandId]);
  const row = earlier.rows[0];
  if (!row) return null;
  return row.command_type === type && JSON.stringify(row.payload) === JSON.stringify(payload) ? { receipt: row.receipt } : 'reused';
}

async function inTransaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** I23: the test clock of a test account; null for any other account (it has none). */
export async function readTestClock(pool: Pool, accountId: string, instanceNow: Date): Promise<TestClock | null> {
  const account = await pool.query<{ days: number }>('SELECT test_clock_offset_days AS days FROM accounts WHERE id = $1 AND is_test', [accountId]);
  const days = account.rows[0]?.days;
  return days === undefined ? null : { offsetDays: days, now: new Date(instanceNow.getTime() + days * DAY_MS).toISOString() };
}

/**
 * I23: what the instance has recorded as spent for the calling test account (every invocation of its learning, whichever role, and its
 * summaries); a real account has no reading. A caller measures a span (a nightly run) as the difference of two readings. Invocations
 * without a known cost are counted apart: a cap cannot cover them.
 */
export async function readTestSpend(pool: Pool, accountId: string): Promise<TestSpend | null> {
  const account = await pool.query('SELECT 1 FROM accounts WHERE id = $1 AND is_test', [accountId]);
  if (!account.rowCount) return null;
  const result = await pool.query<{ usd: string; invocations: number; unknown: number }>(
    `WITH projects_of AS (SELECT id FROM projects WHERE account_id = $1), spent AS (
       SELECT a.cost_usd, a.cost_provenance FROM provider_attempts a
       WHERE a.status <> 'sending' AND (
         a.tutor_turn_id IN (SELECT id FROM tutor_turns WHERE account_id = $1)
         OR a.notebook_project_id IN (SELECT id FROM projects_of)
         OR a.evaluation_run_id IN (SELECT r.id FROM exercise_evaluation_runs r JOIN exercise_administrations x ON x.id = r.exercise_id WHERE x.project_id IN (SELECT id FROM projects_of))
         OR a.exercise_preparation_work_id IN (SELECT work_id FROM exercise_preparations WHERE project_id IN (SELECT id FROM projects_of))
         OR a.artifact_id IN (SELECT id FROM static_artifacts WHERE project_id IN (SELECT id FROM projects_of))
         OR a.roadmap_generation_work_id IN (SELECT work_id FROM roadmap_generation_runs WHERE project_id IN (SELECT id FROM projects_of))
         OR a.performance_proposal_work_id IN (SELECT work_id FROM performance_proposal_runs WHERE project_id IN (SELECT id FROM projects_of)))
       UNION ALL SELECT cost_usd, cost_provenance FROM context_summary_attempts WHERE account_id = $1 AND outcome <> 'unavailable')
     SELECT COALESCE(sum(cost_usd), 0)::text AS usd, count(*)::int AS invocations,
       count(*) FILTER (WHERE cost_usd IS NULL OR cost_provenance IS NULL OR cost_provenance IN ('unknown', 'unavailable'))::int AS unknown
     FROM spent`, [accountId]);
  const row = result.rows[0]!;
  return { spentUsd: Number(row.usd), invocations: row.invocations, unknownCostInvocations: row.unknown };
}

export type AdvanceTestClockOutcome = { kind: 'advanced'; receipt: TestClockReceipt } | TestQaRefusal | { kind: 'offset_limit' };

/**
 * I23: moves the clock of the calling test account forward by whole days. The offset is the account's alone and cumulative; the same
 * `commandId` returns the same receipt and does not move it again.
 */
export async function advanceTestClock(pool: Pool, input: { accountId: string; request: AdvanceTestClockRequest; now: Date }): Promise<AdvanceTestClockOutcome> {
  const { accountId, request, now } = input;
  return inTransaction(pool, async (client) => {
    const account = await lockTestAccount(client, accountId, request.commandId, 'NO KEY UPDATE');
    if (!account) return { kind: 'not_allowed' };
    const payload = { days: request.days };
    const earlier = await earlierReceipt<TestClockReceipt>(client, accountId, request.commandId, 'advance_test_clock', payload);
    if (earlier === 'reused') return { kind: 'command_id_reused' };
    if (earlier) return { kind: 'advanced', receipt: earlier.receipt };
    const offsetDays = account.offsetDays + request.days;
    if (offsetDays > TEST_CLOCK_MAX_OFFSET_DAYS) return { kind: 'offset_limit' };
    await client.query('UPDATE accounts SET test_clock_offset_days = $2 WHERE id = $1', [accountId, offsetDays]);
    const receipt: TestClockReceipt = {
      status: 'advanced', commandId: request.commandId, days: request.days, offsetDays, now: new Date(now.getTime() + offsetDays * DAY_MS).toISOString(),
    };
    await client.query(
      `INSERT INTO test_qa_commands (account_id, command_id, command_type, payload, receipt, recorded_at) VALUES ($1, $2, 'advance_test_clock', $3::jsonb, $4::jsonb, $5)`,
      [accountId, request.commandId, JSON.stringify(payload), JSON.stringify(receipt), now]);
    return { kind: 'advanced', receipt };
  });
}

export type ResetTestProjectOutcome = { kind: 'reset'; receipt: TestProjectResetReceipt } | TestQaRefusal | { kind: 'not_found' } | { kind: 'roadmap_not_approved' };

/** What a reset keeps: the project as it was right after the roadmap's approval, and the instance's record of real provider spending. */
const KEPT = ['project', 'goal', 'performances', 'roadmap', 'repository', 'attachments', 'exercise_pool', 'history_of_facts', 'command_receipts', 'provider_costs'];
/** The work of the project's learning: a reset removes it, so a job still queued or running never applies its result to the project. */
const LEARNING_WORK_TYPES = ['evaluate_exercise', 'generate_artifact', 'refresh_artifact_data'];
/** The categories of the receipt counted from project tables (the others are counted from the rows the reset changes). */
const REMOVED_TABLES: Readonly<Partial<Record<TestProjectResetRemoved, readonly string[]>>> = {
  exercises: ['exercise_administrations'],
  evidences: ['exercise_evidences'],
  sessions: ['learning_sessions'],
  conversation: ['tutor_turns', 'tutor_entries'],
  memory: ['target_memory_states', 'memory_snapshots', 'project_learning_cache'],
  review_plans: ['reviews', 'target_reviews', 'review_budget_reservations', 'review_reentry_preparations', 'review_reentry_distribution_items'],
  elo: ['elo_recalculations', 'exercise_selection_blocks'],
  artifacts: ['artifact_events', 'static_artifacts'],
  reference_cases: ['reference_cases'],
  test_out: ['learning_concessions'],
  pretest: ['assessment_runs', 'project_pretest_offers'],
  summaries: ['context_summaries'],
};

/**
 * I23: puts a project of the calling test account back to its approved roadmap, so a QA path can be repeated. It removes the project's
 * learning (exercises administered, evidences and evaluations, sessions and conversation, memory and its snapshots, reviews, Elo,
 * reference cases, test-outs, pretests, summaries, artifacts, open jobs, armed simulations) and keeps the project, its goal, performances,
 * approved roadmap, repository and the exercise items already admitted to the pool (content of the project, not of the learner: a
 * repeated path does not pay their generation again). The provider attempts of what it removes are detached, not deleted: they are the
 * instance's record of real spending (`mentat costs`); their contents go, as technical retention empties them. The receipt lists the
 * categories that had something to remove, with their counts. The account-level review plan is rebuilt from what remains at its next
 * reading. Nothing of another project or account is touched. Locks: account (shared), project, then the learner's plan, the order of a
 * grade's commit and of a review's start, so a reset and a plan written for the same account serialize; a job that started before the
 * reset finds its work gone and discards its result.
 * The same `commandId` returns the same receipt and resets nothing again.
 */
export async function resetTestProject(pool: Pool, input: { accountId: string; request: ResetTestProjectRequest; now: Date }): Promise<ResetTestProjectOutcome> {
  const { accountId, request, now } = input;
  const { projectId } = request;
  return inTransaction(pool, async (client) => {
    const account = await lockTestAccount(client, accountId, request.commandId, 'SHARE');
    if (!account) return { kind: 'not_allowed' };
    const payload = { projectId };
    const earlier = await earlierReceipt<TestProjectResetReceipt>(client, accountId, request.commandId, 'reset_test_project', payload);
    if (earlier === 'reused') return { kind: 'command_id_reused' };
    if (earlier) return { kind: 'reset', receipt: earlier.receipt };
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [projectId, accountId]);
    if (!project.rowCount) return { kind: 'not_found' };
    // The review plan of the account is built under this lock, reading the project's memory and writing its reviews: never across a reset.
    // Taken after the project, the order declared for every path that holds both (`distributeReentryResiduals` in a grade's commit,
    // `startReview` planning the day): project, then the learner's plan.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-plan:${accountId}`]);
    const roadmap = await client.query<{ version: number }>("SELECT version FROM project_roadmaps WHERE project_id = $1 AND status = 'approved'", [projectId]);
    if (!roadmap.rows[0]) return { kind: 'roadmap_not_approved' };

    // Preparations still open (or failed) go with the jobs: one may have been asked for a session the reset removes.
    const work = (await client.query<{ id: string }>(
      `SELECT w.id FROM work_items w LEFT JOIN exercise_preparations ep ON ep.work_id = w.id
       WHERE w.project_id = $1 AND (w.work_type = ANY($2::text[]) OR w.exercise_id IS NOT NULL OR (w.work_type = 'prepare_exercise' AND ep.status IS DISTINCT FROM 'admitted'))`,
      [projectId, LEARNING_WORK_TYPES])).rows.map(({ id }) => id);
    const exercises = (await client.query<{ id: string }>('SELECT id FROM exercise_administrations WHERE project_id = $1', [projectId])).rows.map(({ id }) => id);
    const runs = (await client.query<{ id: string }>('SELECT id FROM exercise_evaluation_runs WHERE exercise_id = ANY($1::uuid[])', [exercises])).rows.map(({ id }) => id);
    const counts: Partial<Record<TestProjectResetRemoved, number>> = { evaluations: runs.length };
    for (const [category, tables] of Object.entries(REMOVED_TABLES) as [TestProjectResetRemoved, readonly string[]][]) {
      let rows = 0;
      for (const table of tables) rows += Number((await client.query<{ n: string }>(`SELECT count(*) AS n FROM ${table} WHERE project_id = $1`, [projectId])).rows[0]!.n);
      counts[category] = rows;
    }

    // Real spending stays: the attempts of everything removed below keep role, model, status, tokens, cost and instants, and lose their
    // owner, every id that leads back to it (work and cycle: a Tutor turn's id) and their contents. A call still running ends into the
    // detached row without writing contents (trigger of 0084).
    const detached = await client.query(
      `UPDATE provider_attempts SET detached_at = $4, tutor_turn_id = NULL, evaluation_run_id = NULL, exercise_preparation_work_id = NULL, artifact_id = NULL,
         work_id = NULL, cycle_id = NULL, simulation_id = NULL, verification_run_id = NULL,
         raw_output = NULL, partial_text = NULL, partial_text_at = NULL, trace = NULL, roadmap_validation_issues = NULL,
         error_message = NULL, request_capabilities = NULL, rejection_reason = NULL
       WHERE tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id = $1) OR evaluation_run_id = ANY($2::uuid[])
         OR exercise_preparation_work_id = ANY($3::uuid[]) OR artifact_id IN (SELECT id FROM static_artifacts WHERE project_id = $1)`,
      [projectId, runs, work, now]);
    await client.query('UPDATE context_summary_attempts SET session_id = NULL WHERE project_id = $1', [projectId]);

    const executions = await client.query('DELETE FROM worker_executions WHERE project_id = $1 AND (work_id = ANY($2::uuid[]) OR cycle_id = ANY($3::uuid[]))', [projectId, work, runs]);
    // Evidences reference their evaluation run without cascade, and the runs go with their work item or administration (cascade): the
    // evidences go first.
    await client.query('DELETE FROM exercise_evidences WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM reference_cases WHERE project_id = $1', [projectId]);
    await client.query('UPDATE exercise_administrations SET tutor_turn_id = NULL WHERE project_id = $1', [projectId]);
    await client.query('DELETE FROM tutor_turns WHERE project_id = $1', [projectId]);
    const jobs = await client.query('DELETE FROM work_items WHERE id = ANY($1::uuid[])', [work]);
    await client.query('DELETE FROM exercise_administrations WHERE project_id = $1', [projectId]);
    for (const table of [
      'exercise_selection_blocks', 'elo_recalculations', 'assessment_runs', 'target_reviews', 'learning_concessions',
      'target_memory_states', 'memory_snapshots', 'project_learning_cache', 'context_summaries', 'reviews',
      'review_budget_reservations', 'review_reentry_preparations', 'review_reentry_distribution_items', 'project_pretest_offers',
      'artifact_events', 'tutor_entries', 'learning_sessions',
    ]) await client.query(`DELETE FROM ${table} WHERE project_id = $1`, [projectId]);
    const simulations = await client.query('UPDATE provider_simulations SET cancelled_at = $2 WHERE project_id = $1 AND remaining > 0 AND cancelled_at IS NULL', [projectId, now]);
    counts.open_jobs = (jobs.rowCount ?? 0) + (executions.rowCount ?? 0);
    counts.simulations = simulations.rowCount ?? 0;
    // A command of the page sent before the reset holds an activation version the reset made stale.
    await client.query('UPDATE projects SET activation_version = activation_version + 1 WHERE id = $1', [projectId]);

    const removedCounts = Object.fromEntries(TEST_PROJECT_RESET_REMOVED.map((category) => [category, counts[category] ?? 0])) as Record<TestProjectResetRemoved, number>;
    const receipt: TestProjectResetReceipt = {
      status: 'reset', commandId: request.commandId, projectId, removed: TEST_PROJECT_RESET_REMOVED.filter((category) => removedCounts[category] > 0),
      removedCounts, providerAttemptsKept: detached.rowCount ?? 0, kept: KEPT,
      initialState: 'roadmap_approved', roadmapVersion: Number(roadmap.rows[0].version), resetAt: (await accountNow(client, accountId, now)).toISOString(),
    };
    await client.query(
      `INSERT INTO test_qa_commands (account_id, command_id, command_type, project_id, payload, receipt, recorded_at) VALUES ($1, $2, 'reset_test_project', $3, $4::jsonb, $5::jsonb, $6)`,
      [accountId, request.commandId, projectId, JSON.stringify(payload), JSON.stringify(receipt), now]);
    return { kind: 'reset', receipt };
  });
}

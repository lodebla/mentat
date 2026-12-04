// FINAL (revisione, voce Spec 6): un commit di valutazione tiene la riga del progetto `FOR UPDATE` e poi prende il lock del piano
// (`distributeReentryResiduals`); il piano prendeva il proprio lock e poi, scrivendo le review, chiedeva la riga del progetto. Ordine
// unico: il piano attende i progetti dell'account prima del proprio lock, così il commit che tiene il progetto ottiene subito il lock
// del piano e nessuno dei due viene interrotto da un deadlock.
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createDatabase, ensureReviewPlan, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const settings = { defaultBudgetSeconds: 600, significantPauseHours: 48, reentryHorizonDays: 7 };
let environment: TestEnvironment;
let database: DatabaseConnection;
let accountId = '';
let projectId = '';

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: true, startWorker: false });
  database = createDatabase(environment.databaseUrl);
  let cookie = '';
  const client = new MentatClient({
    baseUrl: environment.baseUrl!,
    fetch: async (input, init = {}) => {
      const headers = new Headers(init.headers);
      if (cookie) headers.set('cookie', cookie);
      const response = await fetch(input, { ...init, headers });
      const setCookie = response.headers.get('set-cookie');
      if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
      return response;
    },
  });
  await client.bootstrap({ code: await createBootstrapCode(environment), email: 'lock-order@example.test', password: 'a-long-lock-order-password', birthYear: 1990 });
  ({ projectId } = await client.createProject({ commandId: newCommandId(), topic: 'Ordine dei lock', goal: { expectedKnowledge: 'Sapere', expectedCapabilities: 'Fare' } }));
  accountId = (await database.pool.query<{ account_id: string }>('SELECT account_id FROM projects WHERE id = $1', [projectId])).rows[0]!.account_id;
}, 120_000);

afterAll(async () => {
  await database?.pool.end();
  await environment?.close();
});

it('a plan waits for the project an evaluation commit holds before taking the plan lock that commit asks next', async () => {
  const commit = await database.pool.connect();
  try {
    await commit.query('BEGIN');
    await commit.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
    const holderPid = (await commit.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    let settled = false;
    const plan = ensureReviewPlan(database.pool, { accountId, now: new Date('2026-03-02T08:00:00.000Z'), settings }).finally(() => { settled = true; });
    // The plan waits on the lock this transaction holds (not on any other lock in the database).
    await expect.poll(async () => (await database.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))', [holderPid],
    )).rowCount, { timeout: 60_000 }).toBeGreaterThan(0);
    expect(settled).toBe(false);
    // What `distributeReentryResiduals` asks while the grade holds the project: free, because the plan has not taken it.
    await commit.query("SET LOCAL lock_timeout = '5s'");
    await commit.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`review-plan:${accountId}`]);
    await commit.query('COMMIT');
    expect(await plan).toBeGreaterThanOrEqual(0);
  } catch (error) {
    await commit.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    commit.release();
  }
});

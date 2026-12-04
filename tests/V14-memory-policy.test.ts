// V14 at the database boundary: the registry starts with the policy every existing snapshot names, `mentat update` registers a build's
// change once, and a project's migration is one transaction that a second run leaves as it is. The whole flow through the API, the
// worker and the plans is in tests/V14-acceptance.test.ts.
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { waitForCompatibleSchema } from '../packages/db/src/migrations';
import { buildMemoryPolicyDefinition, getInitialMemorySchedulerPolicy, type MemoryPolicyOverride } from '../packages/engine/src/index';
import { buildMemoryPolicy, createDatabase, migrateProjectMemoryPolicy, readActiveMemoryPolicy, readMemoryPolicyStatus, registerMemoryPolicy, type DatabaseConnection } from '../packages/db/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const NOW = new Date('2026-07-06T07:00:00.000Z');
const SETTINGS = { defaultBudgetSeconds: 600 };
let environment: TestEnvironment;
let database: DatabaseConnection;

async function register(override: MemoryPolicyOverride) {
  const client = await database.pool.connect();
  try {
    await client.query('BEGIN');
    const registration = await registerMemoryPolicy(client, await buildMemoryPolicyDefinition(override), NOW);
    await client.query('COMMIT');
    return registration;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function project(): Promise<string> {
  const accountId = randomUUID();
  const projectId = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [accountId, `${accountId}@example.test`, 'not-a-hash', NOW]);
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Join v14', 'ready', $3, $3)", [projectId, accountId, NOW]);
  return projectId;
}

describe('V14: registro delle policy FSRS e migrazione per progetto', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: false, startWorker: false });
    database = createDatabase(environment.databaseUrl, 2);
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  });

  it('fsrs-v1 è la policy di default della libreria, la stessa delle istantanee già scritte; la build di produzione non cambia nulla', async () => {
    const initial = await getInitialMemorySchedulerPolicy();
    expect(await readActiveMemoryPolicy(database.pool)).toEqual(initial);
    // Outside the test mode the override is ignored: production has the build's policy only.
    const production = { ...process.env, MENTAT_TEST_MODE: '', MENTAT_TEST_MEMORY_POLICY: JSON.stringify({ libraryVersion: '9.9.9' }) };
    expect(await buildMemoryPolicy(production)).toEqual(await buildMemoryPolicyDefinition());
    expect(await buildMemoryPolicy({ ...production, MENTAT_TEST_MODE: '1' })).toMatchObject({ libraryVersion: '9.9.9' });
    expect(await register({})).toMatchObject({ status: 'unchanged', version: 'fsrs-v1', rebuild: 'none' });
    expect(JSON.parse(await environment.runCli(['update', '--json'])).memoryPolicy).toMatchObject({ status: 'unchanged', version: 'fsrs-v1', rebuild: 'none' });
  });

  it('una migrazione per progetto è atomica e ripetibile; un progetto nuovo nasce sulla policy attiva', async () => {
    const existing = await project();
    const registration = await register({ libraryVersion: '6.0.1' });
    expect(registration).toMatchObject({ status: 'registered', previousVersion: 'fsrs-v1', rebuild: 'queued' });
    expect(registration.pendingProjects).toBeGreaterThanOrEqual(1);
    expect(await register({ libraryVersion: '6.0.1' })).toMatchObject({ status: 'unchanged', version: registration.version });
    const created = await project();
    const versionOf = async (projectId: string) => (await database.pool.query<{ v: string }>('SELECT memory_policy_version AS v FROM projects WHERE id = $1', [projectId])).rows[0]!.v;
    expect(await versionOf(created)).toBe(registration.version);
    expect(await versionOf(existing)).toBe('fsrs-v1');

    expect(await migrateProjectMemoryPolicy(database.pool, { projectId: existing, now: NOW, settings: SETTINGS })).toBe('migrated');
    expect(await migrateProjectMemoryPolicy(database.pool, { projectId: existing, now: NOW, settings: SETTINGS })).toBe('current');
    expect(await migrateProjectMemoryPolicy(database.pool, { projectId: created, now: NOW, settings: SETTINGS })).toBe('current');
    expect(await versionOf(existing)).toBe(registration.version);
    const facts = await database.pool.query<{ data: unknown }>("SELECT data FROM project_events WHERE project_id = $1 AND event_type = 'memory_policy_migrated'", [existing]);
    expect(facts.rows.map(({ data }) => data)).toEqual([{ policyVersion: registration.version, previousPolicyVersion: 'fsrs-v1' }]);
    const status = await readMemoryPolicyStatus(database.pool);
    expect(status.active).toBe(registration.version);
    expect(status.policies.map(({ schedulerPolicyVersion, libraryVersion }) => [schedulerPolicyVersion, libraryVersion])).toEqual([['fsrs-v1', '6.0.0'], [registration.version, '6.0.1']]);
  });

  it('il piano rigenerato dalla migrazione è quello del giorno dell’account di prova con l’orologio avanzato (I23)', async () => {
    // A test account (I23) whose clock is three days ahead: the classification is fixed at creation.
    const accountId = randomUUID();
    const projectId = randomUUID();
    await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at, is_test, test_clock_offset_days) VALUES ($1, $2, $3, $4, true, 3)', [accountId, `${accountId}@example.test`, 'not-a-hash', NOW]);
    await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Join v14', 'ready', $3, $3)", [projectId, accountId, NOW]);
    // The account's current plan is on its own day, three days after the instance's.
    const accountDay = '2026-07-09';
    const planId = randomUUID();
    await database.pool.query(
      `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need)
       VALUES ($1, $2, 1, $3::date, 'UTC', $4, 600, 600, 'test', 'new_day', '[]'::jsonb)`, [planId, accountId, accountDay, NOW],
    );
    await database.pool.query(
      `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds) VALUES ($1, $2, $3, $4, $5::date, 0, 'proposed', '[]'::jsonb, 0)`,
      [randomUUID(), accountId, projectId, planId, accountDay],
    );
    const registration = await register({ libraryVersion: '6.0.2' });
    expect(registration.status).toBe('registered');
    expect(await migrateProjectMemoryPolicy(database.pool, { projectId, now: NOW, settings: SETTINGS })).toBe('migrated');
    const plans = await database.pool.query<{ version: number; plan_day: string; trigger: string }>(
      'SELECT version, plan_day::text AS plan_day, trigger FROM review_plans WHERE account_id = $1 ORDER BY version', [accountId],
    );
    expect(plans.rows).toEqual([{ version: 1, plan_day: accountDay, trigger: 'new_day' }, { version: 2, plan_day: accountDay, trigger: 'policy_migration' }]);
    const reviews = await database.pool.query<{ status: string }>('SELECT status FROM reviews WHERE plan_id = $1', [planId]);
    expect(reviews.rows).toEqual([{ status: 'superseded' }]);
  });

  it('web e worker di una build con un’altra policy non partono finché `mentat update` non la registra, e non scrivono fatti', async () => {
    const facts = async () => (await database.pool.query<{ count: number }>('SELECT count(*)::int AS count FROM project_events')).rows[0]!.count;
    const factsBefore = await facts();
    const override = { configuration: { desiredRetention: 0.85 } };
    let started = false;
    const waiting = waitForCompatibleSchema(environment.databaseUrl, { process: 'worker', pollMilliseconds: 100, memoryPolicy: await buildMemoryPolicyDefinition(override) })
      .then(() => { started = true; });
    // A «nothing happens» check: five polls of the 100 ms schedule check.
    await delay(500);
    expect(started).toBe(false);
    expect(await facts()).toBe(factsBefore);
    // The update of that build registers it: the processes go on.
    expect(await register(override)).toMatchObject({ status: 'registered' });
    await waiting;
    expect(started).toBe(true);
    expect(await facts()).toBe(factsBefore);
  });
});

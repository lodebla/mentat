// TZ: one time zone per account (IANA name), the only one: the review plan day and the reminders read it. Real web server and Postgres,
// no waiting. The web process reads the fixed instant `now` (its clock is fixed at start); later instants (fake clock) go straight to the
// database functions the routes and the worker call. The rule across a change of zone is `reviewPlanDay` (packages/engine/src/
// review-plan.ts): the latest plan's day stays the plan day until it is over both in its own zone and in the account's; then the
// account's date counts.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_REMINDER_LIMITS } from '../packages/engine/src/index';
import { accountPlanDay, checkReminder, createDatabase, ensureReviewPlan, hasPlannedReview, readProgressReading, setReminderPreferences, type DatabaseConnection } from '../packages/db/src/index';
import { applyMigrations, MIGRATION_ADVISORY_LOCK } from '../packages/db/src/migrations';
import { MentatApiError, MentatClient, newCommandId } from '../packages/sdk/src/index';
import { reviewPlanSettings } from '../packages/instance/src/review-settings';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const PASSWORD = 'a-long-tz-time-zone-password';
const now = new Date('2026-01-02T12:00:00.000Z');
const settings = reviewPlanSettings(); // the same settings the web process reads
let environment: TestEnvironment;
let database: DatabaseConnection;

/** A learner signed in: the SDK, and the same cookie for a request the SDK would refuse to send. */
interface Learner { readonly accountId: string; readonly client: MentatClient; readonly fetch: typeof fetch }

async function learner(email: string): Promise<Learner> {
  const { accountId } = JSON.parse(await environment.runCli(['create-test-account', '--email', email, '--password', PASSWORD, '--birth-year', '1990', '--json'])) as { accountId: string };
  let cookie = '';
  const signedIn: typeof fetch = async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) headers.set('cookie', cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
  const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: signedIn });
  await client.login({ identifier: email, password: PASSWORD });
  return { accountId, client, fetch: signedIn };
}

const refusal = (promise: Promise<unknown>) => promise.then(() => null, (error: unknown) => (error instanceof MentatApiError ? error.status : error));

/** Every version of the learner's plan, oldest first: day and zone. */
async function planVersions(accountId: string): Promise<{ version: number; planDay: string; timeZone: string }[]> {
  return (await database.pool.query<{ version: number; plan_day: string; time_zone: string }>(
    'SELECT version, plan_day::text AS plan_day, time_zone FROM review_plans WHERE account_id = $1 ORDER BY version', [accountId],
  )).rows.map((row) => ({ version: Number(row.version), planDay: row.plan_day, timeZone: row.time_zone }));
}

describe('TZ: the review plan day follows the account time zone', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    const admin = new MentatClient({ baseUrl: environment.baseUrl! });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'tz-admin@example.test', password: PASSWORD, birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('saves the browser zone once, never over the learner choice, and refuses anything that is not an IANA name', async () => {
    const { client, fetch: signedIn } = await learner('tz-account@example.test');
    expect(await client.getTimeZone()).toEqual({ timeZone: null });
    for (const timeZone of ['+01:00', 'Not/AZone', 'Europe/Rome; DROP TABLE accounts', 'Europe/../etc/passwd']) {
      expect(await refusal(client.setTimeZone({ timeZone }))).toBe(400);
    }
    const put = (body: unknown) => signedIn(`${environment.baseUrl}/api/account/time-zone`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await put({ timeZone: `Europe/${'x'.repeat(64)}` })).status).toBe(400);
    expect((await put({ timeZone: 'Europe/Rome', extra: true })).status).toBe(400);
    expect((await fetch(`${environment.baseUrl}/api/account/time-zone`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ timeZone: 'Europe/Rome' }) })).status).toBe(401);
    expect(await client.getTimeZone()).toEqual({ timeZone: null });

    // First access: the browser's zone, spelled as the runtime canonicalizes it, is saved without asking.
    expect(await client.setTimeZone({ timeZone: 'america/new_york', onlyIfUnset: true })).toEqual({ timeZone: 'America/New_York' });
    // Another tab or a later page load sending its own zone does not replace it.
    expect(await client.setTimeZone({ timeZone: 'Asia/Tokyo', onlyIfUnset: true })).toEqual({ timeZone: 'America/New_York' });
    // The learner's choice from the profile does.
    expect(await client.setTimeZone({ timeZone: 'Asia/Tokyo' })).toEqual({ timeZone: 'Asia/Tokyo' });
    expect(await client.getTimeZone()).toEqual({ timeZone: 'Asia/Tokyo' });
    expect(await refusal(client.setTimeZone({ timeZone: 'Mars/Olympus' }))).toBe(400);
    expect(await client.getTimeZone()).toEqual({ timeZone: 'Asia/Tokyo' });

    // Two tabs at first access save one zone, and both are told the same one.
    const { client: twoTabs } = await learner('tz-two-tabs@example.test');
    const answers = await Promise.all([
      twoTabs.setTimeZone({ timeZone: 'Europe/Rome', onlyIfUnset: true }),
      twoTabs.setTimeZone({ timeZone: 'Asia/Tokyo', onlyIfUnset: true }),
    ]);
    expect(answers[0]).toEqual(answers[1]);
    expect(await twoTabs.getTimeZone()).toEqual(answers[0]);
  }, 120_000);

  it('reminders count in the account zone, and a zone sent with the reminder becomes the account zone: there is no second one', async () => {
    const { accountId, client } = await learner('tz-reminders@example.test');
    expect((await client.getReminderPreferences()).timeZone).toBe('UTC');
    await client.setTimeZone({ timeZone: 'Europe/Rome' });
    expect((await client.getReminderPreferences()).timeZone).toBe('Europe/Rome');

    const receipt = await client.setReminderPreferences({ commandId: newCommandId(), enabled: false, channel: null, localTime: null, timeZone: 'Asia/Tokyo' });
    expect(receipt.preferences.timeZone).toBe('Asia/Tokyo');
    expect(await client.getTimeZone()).toEqual({ timeZone: 'Asia/Tokyo' });
    expect(await refusal(client.setReminderPreferences({ commandId: newCommandId(), enabled: false, channel: null, localTime: null, timeZone: '+09:00' }))).toBe(400);
    expect(await client.getTimeZone()).toEqual({ timeZone: 'Asia/Tokyo' });
    const columns = await database.pool.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'learner_reminder_preferences' AND column_name LIKE '%zone%'");
    expect(columns.rows).toEqual([]);

    // The reminder at 09:00 is due in Tokyo at 01:00 UTC (10:00 there), not yet in Rome (02:00): the worker reads the account's zone.
    const services = { email: true, push: false };
    await database.pool.query('UPDATE accounts SET email_verified_at = $2 WHERE id = $1', [accountId, now]);
    expect(await setReminderPreferences(database.pool, { accountId, commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', services, now }))
      .toMatchObject({ kind: 'completed', receipt: { preferences: { timeZone: 'Asia/Tokyo' } } });
    const at = new Date('2026-01-02T01:00:00.000Z');
    expect(await checkReminder(database.pool, { accountId, now: at, services, limits: DEFAULT_REMINDER_LIMITS })).toEqual({ send: false, reason: 'nothing_due' });
    await client.setTimeZone({ timeZone: 'Europe/Rome' });
    expect(await checkReminder(database.pool, { accountId, now: at, services, limits: DEFAULT_REMINDER_LIMITS })).toEqual({ send: false, reason: 'before_chosen_time' });
  }, 120_000);

  it('dates the plan in the account zone, in UTC without one, for every reader of the plan day', async () => {
    const utc = await learner('tz-plan-utc@example.test');
    expect(await utc.client.getReviewPlan()).toMatchObject({ planDay: '2026-01-02', timeZone: 'UTC' });

    // 12:00 UTC is already 01:00 of 3 January in Auckland (UTC+13 in summer).
    const auckland = await learner('tz-plan-auckland@example.test');
    await auckland.client.setTimeZone({ timeZone: 'Pacific/Auckland' });
    expect(await accountPlanDay(database.pool, auckland.accountId, now)).toEqual({ planDay: '2026-01-03', timeZone: 'Pacific/Auckland' });
    expect(await auckland.client.getReviewPlan()).toMatchObject({ planDay: '2026-01-03', timeZone: 'Pacific/Auckland' });

    // The Tutor's «review planned today» reads the same day: a proposal on the plan of 3 January is today's in Auckland.
    const projectId = randomUUID();
    await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Fusi', 'ready', $3, $3)", [projectId, auckland.accountId, now]);
    const plan = (await database.pool.query<{ id: string }>('SELECT id FROM review_plans WHERE account_id = $1 ORDER BY version DESC LIMIT 1', [auckland.accountId])).rows[0]!;
    const items = [{ targetId: 't1', targetRevision: '1', conceptId: 'k', level: 2, recallOnly: true, reason: 'due', estimatedDurationSeconds: 45 }];
    await database.pool.query(
      `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds)
       VALUES ($1, $2, $3, $4, '2026-01-03', 0, 'proposed', $5::jsonb, 45)`, [randomUUID(), auckland.accountId, projectId, plan.id, JSON.stringify(items)],
    );
    expect(await hasPlannedReview(database.pool, auckland.accountId, now)).toBe(true);
    expect(await accountPlanDay(database.pool, utc.accountId, now)).toEqual({ planDay: '2026-01-02', timeZone: 'UTC' });
  }, 120_000);

  it('westward across midnight: today\'s plan stays until midnight in the new zone, never a second plan for its date', async () => {
    const { accountId, client } = await learner('tz-westward@example.test');
    await client.setTimeZone({ timeZone: 'Europe/Rome' });
    const today = await client.getReviewPlan(); // 13:00 of 2 January in Rome
    expect(today).toMatchObject({ planDay: '2026-01-02', timeZone: 'Europe/Rome' });

    await client.setTimeZone({ timeZone: 'America/New_York' }); // 07:00 of 2 January in New York
    expect(await client.getReviewPlan()).toMatchObject({ version: today.version, planDay: '2026-01-02', timeZone: 'Europe/Rome' });
    // 23:30 in Rome, then 02:00 of 3 January in Rome while New York is still on 2 January: the same plan.
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-02T22:30:00.000Z'), settings })).toBe(today.version);
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T01:00:00.000Z'), settings })).toBe(today.version);
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T04:59:00.000Z'), settings })).toBe(today.version);
    // Midnight in New York: the plan of 3 January, in the new zone.
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T05:00:00.000Z'), settings })).toBe(today.version + 1);
    expect(await planVersions(accountId)).toEqual([
      { version: today.version, planDay: '2026-01-02', timeZone: 'Europe/Rome' },
      { version: today.version + 1, planDay: '2026-01-03', timeZone: 'America/New_York' },
    ]);
  }, 120_000);

  it('eastward across midnight: today\'s plan stays until midnight in the old zone, then the new zone\'s date with no day skipped', async () => {
    const { accountId, client } = await learner('tz-eastward@example.test');
    await client.setTimeZone({ timeZone: 'America/New_York' });
    const today = await client.getReviewPlan(); // 07:00 of 2 January in New York
    expect(today).toMatchObject({ planDay: '2026-01-02', timeZone: 'America/New_York' });

    await client.setTimeZone({ timeZone: 'Europe/Rome' }); // 13:00 of 2 January in Rome
    expect(await client.getReviewPlan()).toMatchObject({ version: today.version, planDay: '2026-01-02', timeZone: 'America/New_York' });
    // 20:00 in New York is already 02:00 of 3 January in Rome; 23:59 in New York: still the plan of 2 January.
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T01:00:00.000Z'), settings })).toBe(today.version);
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T04:59:00.000Z'), settings })).toBe(today.version);
    // Midnight in New York, 06:00 of 3 January in Rome: the plan of 3 January, in the new zone; no date skipped.
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T05:00:00.000Z'), settings })).toBe(today.version + 1);
    expect(await planVersions(accountId)).toEqual([
      { version: today.version, planDay: '2026-01-02', timeZone: 'America/New_York' },
      { version: today.version + 1, planDay: '2026-01-03', timeZone: 'Europe/Rome' },
    ]);
  }, 120_000);

  it('a plan made before the account had a zone keeps its UTC date until the rule releases it: one plan, the done review counted once', async () => {
    // The instance upgrade, or a first access whose zone request failed: the plan of 2 January is dated in UTC, a review of it done.
    const { accountId, client } = await learner('tz-before-zone@example.test');
    const projectId = randomUUID();
    await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Fusi', 'ready', $3, $3)", [projectId, accountId, now]);
    const first = await client.getReviewPlan();
    expect(first).toMatchObject({ planDay: '2026-01-02', timeZone: 'UTC' });
    const planId = (await database.pool.query<{ id: string }>('SELECT id FROM review_plans WHERE account_id = $1 AND version = $2', [accountId, first.version])).rows[0]!.id;
    const items = [{ targetId: 't1', targetRevision: '1', conceptId: 'k', level: 2, recallOnly: true, reason: 'due', estimatedDurationSeconds: 120 }];
    await database.pool.query(
      `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds, started_at, completed_at, end_reason)
       VALUES ($1, $2, $3, $4, '2026-01-02', 0, 'completed', $5::jsonb, 120, '2026-01-02T10:00:00.000Z', '2026-01-02T10:05:00.000Z', 'plan_completed')`,
      [randomUUID(), accountId, projectId, planId, JSON.stringify(items)],
    );
    const before = await client.getReviewPlan();
    expect(before.projects.filter((project) => project.projectId === projectId)).toMatchObject([{ status: 'completed' }]);

    // 12:00 UTC of 2 January is 01:00 of 3 January in Auckland, east of UTC: inside the window the plan stays as it is.
    expect(await client.setTimeZone({ timeZone: 'Pacific/Auckland', onlyIfUnset: true })).toEqual({ timeZone: 'Pacific/Auckland' });
    expect(await client.getReviewPlan()).toEqual(before);
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-02T23:59:00.000Z'), settings })).toBe(before.version);
    expect(await planVersions(accountId)).toEqual([{ version: before.version, planDay: '2026-01-02', timeZone: 'UTC' }]);
    // Midnight UTC: the plan of 2 January is over in both zones; Auckland's date counts, already 3 January, with no date repeated.
    expect(await ensureReviewPlan(database.pool, { accountId, now: new Date('2026-01-03T00:00:00.000Z'), settings })).toBe(before.version + 1);
    expect((await planVersions(accountId)).at(-1)).toEqual({ version: before.version + 1, planDay: '2026-01-03', timeZone: 'Pacific/Auckland' });
  }, 120_000);

  it('the progress reading takes today from the planner: inside the kept window the kept plan\'s unstarted reviews are still open', async () => {
    const { accountId, client } = await learner('tz-progress@example.test');
    await client.setTimeZone({ timeZone: 'Europe/Rome' });
    const projectId = randomUUID();
    await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Fusi', 'ready', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')", [projectId, accountId]);
    const planId = randomUUID();
    await database.pool.query(
      `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need)
       VALUES ($1, $2, 1, '2026-01-02', 'Europe/Rome', '2026-01-02T08:00:00.000Z', 600, 600, 'v1', 'new_day', '[]'::jsonb)`, [planId, accountId]);
    const items = [{ targetId: 'a', targetRevision: '1', conceptId: 'k', level: 2, recallOnly: true, reason: 'due', estimatedDurationSeconds: 45 }];
    await database.pool.query(
      `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds)
       VALUES ($1, $2, $3, $4, '2026-01-02', 0, 'proposed', $5::jsonb, 45)`, [randomUUID(), accountId, projectId, planId, JSON.stringify(items)]);
    await client.setTimeZone({ timeZone: 'America/New_York' }); // westward
    const dayOf = async (at: string) => (await readProgressReading(database.pool, { accountId, projectId, now: new Date(at) }))!.reviews!.days;
    // 02:00 of 3 January in Rome, 20:00 of 2 January in New York: the planner still offers the plan of 2 January.
    expect(await accountPlanDay(database.pool, accountId, new Date('2026-01-03T01:00:00.000Z'))).toMatchObject({ planDay: '2026-01-02' });
    expect(await dayOf('2026-01-03T01:00:00.000Z')).toEqual([expect.objectContaining({ planDay: '2026-01-02', notCompletedTargetIds: [], notYetObservableTargetIds: ['a'] })]);
    // Midnight in New York: the day is over, its review not done.
    expect(await dayOf('2026-01-03T05:00:00.000Z')).toEqual([expect.objectContaining({ planDay: '2026-01-02', notCompletedTargetIds: ['a'], notYetObservableTargetIds: [] })]);
  }, 120_000);

  it('a stored zone the runtime does not know (Postgres did) counts as UTC for the plan and the reminders, without failing', async () => {
    const { accountId, client } = await learner('tz-unknown-to-runtime@example.test');
    await database.pool.query("UPDATE accounts SET time_zone = 'Not/AZone', email_verified_at = $2 WHERE id = $1", [accountId, now]);
    expect(await client.getTimeZone()).toEqual({ timeZone: 'Not/AZone' });
    expect(await client.getReviewPlan()).toMatchObject({ planDay: '2026-01-02', timeZone: 'UTC' });
    const services = { email: true, push: false };
    expect(await setReminderPreferences(database.pool, { accountId, commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', services, now }))
      .toMatchObject({ kind: 'completed' });
    // 08:59 UTC: before the chosen time, read in UTC.
    expect(await checkReminder(database.pool, { accountId, now: new Date('2026-01-02T08:59:00.000Z'), services, limits: DEFAULT_REMINDER_LIMITS })).toEqual({ send: false, reason: 'before_chosen_time' });
    expect(await checkReminder(database.pool, { accountId, now: new Date('2026-01-02T09:00:00.000Z'), services, limits: DEFAULT_REMINDER_LIMITS })).toEqual({ send: false, reason: 'nothing_due' });
  }, 120_000);

  // Last: it takes the schema back to before 0088 and forward again.
  it('the upgrade moves to the account every reminder zone Postgres knows, in its spelling, and leaves offsets and unknown names unset', async () => {
    const chosen = await learner('tz-upgrade-rome@example.test');
    const defaulted = await learner('tz-upgrade-default@example.test');
    const untouched = await learner('tz-upgrade-none@example.test');
    // Spellings the old command accepted: an offset (which Postgres reads with the opposite sign of ISO 8601) and a name nobody knows
    // stay unset; a known name in another case is moved, spelled as Postgres spells it.
    const refused: (Learner & { timeZone: string })[] = [];
    for (const [index, timeZone] of ['+09:00', 'Mars/Olympus'].entries()) refused.push({ timeZone, ...(await learner(`tz-upgrade-refused-${index}@example.test`)) });
    const lowerCase = await learner('tz-upgrade-lower-case@example.test');
    const client = await database.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_ADVISORY_LOCK]);
      await client.query('ALTER TABLE accounts DROP COLUMN time_zone');
      await client.query("ALTER TABLE learner_reminder_preferences ADD COLUMN time_zone text NOT NULL DEFAULT 'UTC'");
      await client.query("DELETE FROM mentat_schema_migrations WHERE name = '0088_TZ_account_time_zone.sql'");
      await client.query(
        `INSERT INTO learner_reminder_preferences (account_id, enabled, channel, local_time, time_zone, updated_at)
         VALUES ($1, false, 'email', '08:30', 'Europe/Rome', $3), ($2, false, null, null, DEFAULT, $3)`,
        [chosen.accountId, defaulted.accountId, now],
      );
      for (const { accountId, timeZone } of [...refused, { accountId: lowerCase.accountId, timeZone: 'europe/rome' }]) {
        await client.query("INSERT INTO learner_reminder_preferences (account_id, enabled, channel, local_time, time_zone, updated_at) VALUES ($1, false, null, null, $2, $3)", [accountId, timeZone, now]);
      }
      expect(await applyMigrations(client, now)).toEqual(['0088_TZ_account_time_zone.sql']);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    expect(await chosen.client.getTimeZone()).toEqual({ timeZone: 'Europe/Rome' });
    expect(await chosen.client.getReminderPreferences()).toMatchObject({ enabled: false, channel: 'email', localTime: '08:30', timeZone: 'Europe/Rome' });
    expect(await defaulted.client.getTimeZone()).toEqual({ timeZone: null });
    expect(await untouched.client.getTimeZone()).toEqual({ timeZone: null });
    for (const { client: refusedClient } of refused) {
      expect(await refusedClient.getTimeZone()).toEqual({ timeZone: null });
      expect((await refusedClient.getReminderPreferences()).timeZone).toBe('UTC');
    }
    expect(await lowerCase.client.getTimeZone()).toEqual({ timeZone: 'Europe/Rome' });
    expect((await lowerCase.client.getReminderPreferences()).timeZone).toBe('Europe/Rome');
    // Unset, the browser's zone is still taken at the next access.
    expect(await defaulted.client.setTimeZone({ timeZone: 'Asia/Tokyo', onlyIfUnset: true })).toEqual({ timeZone: 'Asia/Tokyo' });
    expect(await refused[0]!.client.setTimeZone({ timeZone: 'Asia/Tokyo', onlyIfUnset: true })).toEqual({ timeZone: 'Asia/Tokyo' });
  }, 120_000);
});

// I18 review (`reviews/I18-review.md`): the return is the learner's, across projects, and counts the study resumed in a session still active;
// the reviews of today's plan not started yet are not yet observable; a failure of the review reading leaves the rest of the reading served.
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appendProjectEvent, createDatabase, readProgressReading, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
const PASSWORD = 'a-long-i18-review-password';
const START = new Date('2026-11-17T10:00:00.000Z');
const at = (days: number, minutes = 0) => new Date(START.getTime() + days * DAY + minutes * 60_000);

let environment: TestEnvironment;
let database: DatabaseConnection;
const now = START;

async function account(email: string): Promise<string> {
  return (JSON.parse(await environment.runCli(['create-test-account', '--email', email, '--password', PASSWORD, '--birth-year', '1990', '--json'])) as { accountId: string }).accountId;
}

async function project(accountId: string): Promise<string> {
  const projectId = randomUUID();
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Ritorno', 'ready', $3, $3)", [projectId, accountId, START]);
  return projectId;
}

async function fact(projectId: string, type: 'session_switched' | 'study_activity_recorded', when: Date, refs: Record<string, string> = {}): Promise<void> {
  await appendProjectEvent(database.pool, { projectId, type, now: when, refs: { projectId, ...refs }, data: type === 'session_switched' ? { sessions: [] } : { kind: 'exercise_answered', targetIds: [] } });
}

/** One plan version of the day with the project's share of it, as V03 writes it. */
async function planDay(accountId: string, projectId: string, version: number, day: string, status: 'proposed' | 'started', targetIds: string[]): Promise<void> {
  const planId = randomUUID();
  await database.pool.query(
    `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need, facts_published_at)
     VALUES ($1, $2, $3, $4::date, 'UTC', $5, 600, 600, 'v1', 'new_day', '[]'::jsonb, $5)`, [planId, accountId, version, day, `${day}T06:00:00.000Z`]);
  const items = targetIds.map((targetId) => ({ targetId, targetRevision: '1', conceptId: 'k', level: 2, recallOnly: true, reason: 'due', estimatedDurationSeconds: 45 }));
  await database.pool.query(
    `INSERT INTO reviews (id, account_id, project_id, plan_id, plan_day, rank, status, items, estimated_seconds, started_at)
     VALUES ($1, $2, $3, $4, $5::date, 0, $6, $7::jsonb, $8, $9)`,
    [randomUUID(), accountId, projectId, planId, day, status, JSON.stringify(items), 45 * items.length, status === 'started' ? `${day}T07:00:00.000Z` : null]);
}

describe('I18 review: a learner-wide return, today not yet observable, a review reading that fails alone', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    const admin = new MentatClient({ baseUrl: environment.baseUrl! });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'i18-review-admin@example.test', password: PASSWORD, birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('a session on another project of the learner on the third day is a return, read the same in every project', async () => {
    const accountId = await account('i18-review-projects@example.test');
    const first = await project(accountId);
    const second = await project(accountId);
    await fact(first, 'session_switched', at(0));
    await fact(second, 'session_switched', at(3));
    for (const projectId of [first, second]) {
      const reading = await readProgressReading(database.pool, { accountId, projectId, now: at(10) });
      expect(reading!.reviews).toMatchObject({ return: { returnedInFirstWeek: 'yes', sessionsPerWeek: [2, 0], firstSessionAt: at(0).toISOString() } });
    }
  }, 60_000);

  it('study resumed in the session still active days later is a session; answers minutes apart are the same one', async () => {
    const accountId = await account('i18-review-active@example.test');
    const projectId = await project(accountId);
    await fact(projectId, 'session_switched', at(0));
    await fact(projectId, 'study_activity_recorded', at(0, 5));
    await fact(projectId, 'study_activity_recorded', at(0, 20));
    await fact(projectId, 'study_activity_recorded', at(3));
    await fact(projectId, 'study_activity_recorded', at(3, 10));
    const reading = await readProgressReading(database.pool, { accountId, projectId, now: at(10) });
    expect(reading!.reviews!.return).toMatchObject({ returnedInFirstWeek: 'yes', sessionsPerWeek: [2, 0] });
  }, 60_000);

  it('a move of the chat to another node days later is no start of a session (ONECHAT)', async () => {
    const accountId = await account('i18-review-move@example.test');
    const projectId = await project(accountId);
    await fact(projectId, 'session_switched', at(0));
    await fact(projectId, 'session_switched', at(3), { nodeChangeId: randomUUID() });
    const reading = await readProgressReading(database.pool, { accountId, projectId, now: at(10) });
    expect(reading!.reviews!.return).toMatchObject({ returnedInFirstWeek: 'no', sessionsPerWeek: [1, 0] });
  }, 60_000);

  it('today\'s proposal not started yet is not yet observable; a past day not done is not completed', async () => {
    const accountId = await account('i18-review-today@example.test');
    const projectId = await project(accountId);
    await planDay(accountId, projectId, 1, '2026-11-18', 'proposed', ['a', 'b']);
    await planDay(accountId, projectId, 2, '2026-11-19', 'proposed', ['c']);
    const reading = await readProgressReading(database.pool, { accountId, projectId, now: new Date('2026-11-19T09:00:00.000Z') });
    expect(reading!.reviews!.adherence).toMatchObject({ value: 0, denominator: { value: 2 }, unmeasured: { count: 1 } });
    expect(reading!.reviews!.days).toEqual([
      expect.objectContaining({ planDay: '2026-11-18', notCompletedTargetIds: ['a', 'b'], notYetObservableTargetIds: [] }),
      expect.objectContaining({ planDay: '2026-11-19', notCompletedTargetIds: [], notYetObservableTargetIds: ['c'] }),
    ]);
  }, 60_000);

  it('a failure of the review reading leaves the rest of the reading served, with the review part unavailable', async () => {
    const accountId = await account('i18-review-failure@example.test');
    const projectId = await project(accountId);
    // The sessions query breaks (as a time zone Postgres does not know, or anomalous data, would): the reading of I03/I07/I08 is still read.
    const pool = new Proxy(database.pool, {
      get(target, property, receiver) {
        if (property !== 'connect') return Reflect.get(target, property, receiver) as unknown;
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(inner, name, innerReceiver) {
              if (name !== 'query') return Reflect.get(inner, name, innerReceiver) as unknown;
              return (text: unknown, ...rest: unknown[]) => typeof text === 'string' && text.includes("'session_switched'")
                ? Promise.reject(new Error('broken review reading'))
                : (inner.query as (...args: unknown[]) => unknown)(text, ...rest);
            },
          });
        };
      },
    });
    const reading = await readProgressReading(pool, { accountId, projectId, now: at(1) });
    expect(reading!.reviews).toBeNull();
    expect(reading!.measures.length).toBeGreaterThan(0);
    expect(reading!.retention.windows.length).toBeGreaterThan(0);
  }, 60_000);
});

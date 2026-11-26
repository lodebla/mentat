// V13: `mentat erase --project` reaches every review record of the learner that names the project, also those kept with another project
// (a return's distribution, the day's budget) and the account's plan; the rest of the learner's review history stays and is exported.
// The return, its distribution and the budget are written at the database boundary: producing a failed sample of a return in two
// projects needs the whole V07/V09 flow, which the acceptance tests already run for one project.
import { randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

let environment: TestEnvironment;
let learner: MentatClient;
let cookie = '';
let accountId = '';

const withCookie: typeof fetch = async (input, init = {}) => {
  const headers = new Headers(init.headers);
  if (cookie) headers.set('cookie', cookie);
  return fetch(input, { ...init, headers });
};

function readZip(archive: Buffer): Map<string, string> {
  let end = archive.length - 22;
  while (end >= 0 && archive.readUInt32LE(end) !== 0x06054b50) end -= 1;
  const entries = new Map<string, string>();
  let offset = archive.readUInt32LE(end + 16);
  for (let index = 0; index < archive.readUInt16LE(end + 10); index += 1) {
    const method = archive.readUInt16LE(offset + 10);
    const size = archive.readUInt32LE(offset + 20);
    const nameLength = archive.readUInt16LE(offset + 28);
    const local = archive.readUInt32LE(offset + 42);
    const name = archive.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28);
    const data = archive.subarray(start, start + size);
    entries.set(name, (method === 0 ? Buffer.from(data) : inflateRawSync(data)).toString('utf8'));
    offset += 46 + nameLength + archive.readUInt16LE(offset + 30) + archive.readUInt16LE(offset + 32);
  }
  return entries;
}

async function exported(): Promise<(id: string) => string> {
  await learner.requestDataExport({ commandId: newCommandId() });
  await expect.poll(async () => (await learner.getDataExport())?.status, { timeout: 60_000 }).toBe('completed');
  const response = await withCookie(`${environment.baseUrl!}${(await learner.getDataExport())!.downloadUrl!}`);
  expect(response.status).toBe(200);
  const entries = readZip(Buffer.from(await response.arrayBuffer()));
  return (id) => entries.get(`data/${id}.json`)!;
}

/** A return referenced by `kept`, whose distribution puts a concept of each project first and places reviews of both; a budget reserved by both. */
async function seedReviewHistory(erased: string, kept: string): Promise<void> {
  const database = createDatabase(environment.databaseUrl);
  const now = environment.clock.now();
  const day = now.toISOString().slice(0, 10);
  const planId = randomUUID();
  const reentryId = randomUUID();
  const distributionId = randomUUID();
  const budgetId = randomUUID();
  try {
    await database.pool.query(
      `INSERT INTO review_plans (id, account_id, version, plan_day, time_zone, calculated_at, budget_seconds, available_seconds, rules_version, trigger, need, facts_published_at)
       VALUES ($1, $2, 1, $3::date, 'UTC', $4, 600, 600, 'v13-fixture', 'reentry', $5::jsonb, $4)`,
      [planId, accountId, day, now, JSON.stringify([erased, kept].map((projectId) => ({ projectId, targetId: 't1', reason: 'due' })))],
    );
    await database.pool.query(
      `INSERT INTO review_reentries (id, account_id, reference_activity_id, reference_activity_at, reference_project_id, reference_node_id, occurred_at, plan_id, plan_day, facts_published_at)
       VALUES ($1, $2, $3, $4, $5, 'joins', $4, $6, $7::date, $4)`,
      [reentryId, accountId, randomUUID(), now, kept, planId, day],
    );
    await database.pool.query(
      `INSERT INTO review_reentry_preparations (reentry_id, project_id, target_id, target_revision, level) VALUES ($1, $2, 't1', '1', 2), ($1, $3, 't1', '1', 2)`,
      [reentryId, erased, kept],
    );
    await database.pool.query(
      `INSERT INTO review_reentry_distributions (id, reentry_id, account_id, version, recorded_at, horizon_days, first_day, last_day, priority_concepts, facts_published_at)
       VALUES ($1, $2, $3, 1, $4, 3, $5::date, $5::date, $6::jsonb, $4)`,
      [distributionId, reentryId, accountId, now, day, JSON.stringify([{ projectId: erased, conceptId: 'erased-concept' }, { projectId: kept, conceptId: 'kept-concept' }])],
    );
    await database.pool.query(
      `INSERT INTO review_reentry_distribution_items (distribution_id, project_id, target_id, target_revision, concept_id, plan_day, rank, estimated_seconds)
       VALUES ($1, $2, 't1', '1', 'erased-concept', $4::date, 0, 60), ($1, $3, 't1', '1', 'kept-concept', $4::date, 1, 60)`,
      [distributionId, erased, kept, day],
    );
    await database.pool.query(
      'INSERT INTO learner_review_budgets (id, account_id, budget_day, budget_seconds, reserved_seconds) VALUES ($1, $2, $3::date, 600, 120)',
      [budgetId, accountId, day],
    );
    await database.pool.query(
      `INSERT INTO review_budget_reservations (id, budget_id, account_id, project_id, command_id, seconds, reserved_at)
       VALUES ($1, $3, $4, $5, $1, 60, $7), ($2, $3, $4, $6, $2, 60, $7)`,
      [randomUUID(), randomUUID(), budgetId, accountId, erased, kept, now],
    );
  } finally {
    await database.pool.end();
  }
}

describe('V13: erasing a project reaches the review history kept with the account and with other projects', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, startWorker: true });
    learner = new MentatClient({ baseUrl: environment.baseUrl!, fetch: withCookie });
    const login = await fetch(`${environment.baseUrl!}/api/auth/bootstrap`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: await createBootstrapCode(environment), email: 'v13-erasure@example.test', password: 'a-long-v13-erasure-password', birthYear: 1990 }),
    });
    expect(login.status).toBe(200);
    cookie = login.headers.get('set-cookie')?.split(';', 1)[0] ?? '';
    accountId = (await login.json() as { accountId: string }).accountId;
  }, 120_000);

  afterAll(async () => {
    await environment?.close();
  }, 60_000);

  it('removes the project from plans, returns, distributions and budgets, and keeps the other project’s review history', async () => {
    const goal = { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' };
    const { projectId: erased } = await learner.createProject({ commandId: newCommandId(), topic: 'V13 erased', goal });
    const { projectId: kept } = await learner.createProject({ commandId: newCommandId(), topic: 'V13 kept', goal });
    await seedReviewHistory(erased, kept);

    const before = await exported();
    for (const id of ['review_plans', 'review_reentries', 'review_budgets']) expect(before(id), id).toContain(erased);
    expect(before('review_reentries')).toContain('erased-concept');

    expect(await environment.runCli(['erase', '--project', erased])).toMatch(/erased/);

    const after = await exported();
    for (const id of ['review_plans', 'review_reentries', 'review_budgets']) {
      expect(after(id), id).not.toContain(erased);
      expect(after(id), id).toContain(kept);
    }
    expect(after('review_reentries')).not.toContain('erased-concept');
    expect(after('review_reentries')).toContain('kept-concept');
  }, 300_000);
});

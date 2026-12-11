// V12: the check right before the effect. Work prepared while the account was active (a plan computed but not yet published, a reminder
// job waiting for its slot, a plan or a claim waiting on a deactivation not yet committed) produces nothing once the account is deactivated,
// and what was left unpublished is published intact after the reactivation.
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import type { AcceptedReceipt } from '../packages/contract/src/index';
import {
  checkReminder, claimReminder, createDatabase, ensureReviewPlan, ensureReviewPlanInTransaction, publishReviewPlanFacts, setReminderPreferences, type DatabaseConnection,
} from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { administeredExerciseId, createBootstrapCode, createTestEnvironment, seedStudyPass, type TestEnvironment } from '../packages/testing/src/index';

type ProviderInput = { model: string; tools: { function: { name: string } }[]; messages: { role: string; content: string | { text?: string }[] }[] };
type Jar = { cookie: string };

const ADMIN_EMAIL = 'v12-suspension-admin@example.test';
const EMAIL = 'v12-suspension@example.test';
const PASSWORD = 'a-long-v12-suspension-password';
const DAY = 24 * 3_600_000;
const DAY0 = Date.parse('2026-01-05T07:00:00.000Z');
const at = (day: number, hour: number, minute = 0) => new Date(DAY0 + day * DAY + (hour - 7) * 3_600_000 + minute * 60_000);
const TARGET_IDS = ['t1', 't2'];
const performanceId = crypto.randomUUID();
const settings = { defaultBudgetSeconds: 600, significantPauseHours: 48, reentryHorizonDays: 7 };
const limits = { maxPerDay: 1, stopAfterUnanswered: 3, retryAfterFailureMinutes: 15 };
const services = { email: true, push: false };

const now = new Date(DAY0);
let environment: TestEnvironment | undefined;
let database: DatabaseConnection | undefined;
let provider: Server | undefined;
let accountId = '';
let projectId = '';
let admin: MentatClient;

function fetchWith(jar: Jar): typeof fetch {
  return async (input, init = {}) => {
    const headers = new Headers(init.headers);
    if (jar.cookie) headers.set('cookie', jar.cookie);
    const response = await fetch(input, { ...init, headers });
    const setCookie = response.headers.get('set-cookie');
    if (setCookie) jar.cookie = setCookie.split(';', 1)[0] ?? '';
    return response;
  };
}

function userText(input: ProviderInput): string {
  const content = input.messages.findLast((entry) => entry.role === 'user')?.content ?? '';
  return typeof content === 'string' ? content : content.map((part) => part.text ?? '').join('');
}

const recallItem = {
  itemId: 'v12-suspension-recall', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2,
  type: 'completion', prompt: 'Quale join conserva le righe senza corrispondenza a sinistra?', ordered: true,
  spaces: [{ id: 's1', acceptedAnswers: ['LEFT JOIN'], measurement: 'recall' }], estimatedDurationSeconds: 60, version: 1, status: 'draft',
};

const providerServer = createServer((request, response) => {
  let body = '';
  request.setEncoding('utf8');
  request.on('data', (chunk: string) => { body += chunk; });
  request.on('end', () => {
    const input = JSON.parse(body) as ProviderInput;
    let name = input.tools[0]!.function.name;
    let output: unknown;
    if (input.model === 'roadmap') {
      output = {
        version: '1', concepts: [{ id: 'joins', title: 'Join', estimatedMinutes: 30, prerequisiteIds: [] }],
        targets: TARGET_IDS.map((id) => ({ id, conceptId: 'joins', revision: '1', statement: `Spiegare ${id}`, requiredLevel: 2 })),
        performances: [{ id: performanceId, description: 'Scrivere query', conceptIds: ['joins'] }],
      };
    } else if (input.model === 'generator' && name === 'submit_exercise_decision') {
      output = { decision: 'keep', rationale: 'Il risolutore concorda.', unresolvedSubstantialIssue: false, item: (JSON.parse(userText(input)) as { draft?: object }).draft };
    } else if (input.model === 'generator') {
      const preparation = JSON.parse(userText(input)) as { itemId?: string; targetId?: string; targetRevision?: string };
      name = 'submit_exercise_draft';
      output = { item: { ...recallItem, itemId: preparation.itemId ?? recallItem.itemId, knowledgeTarget: preparation.targetId ?? 't1', targetRevision: preparation.targetRevision ?? '1' } };
    } else if (input.model === 'solver') {
      name = 'submit_solver_feedback';
      output = { answer: 'LEFT JOIN', assumptions: [], missingInformation: [], alternatives: [], cannotDetermine: false };
    } else {
      response.writeHead(500).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    response.write(`data: ${JSON.stringify({
      id: 'controlled', object: 'chat.completion.chunk', created: 1, model: input.model,
      choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(output) } }] }, finish_reason: null }],
    })}\n\n`);
    response.write('data: {"id":"controlled","object":"chat.completion.chunk","created":1,"model":"controlled","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n');
    response.end('data: [DONE]\n\n');
  });
});

async function setActive(active: boolean): Promise<void> {
  expect(await admin.updateAccount(accountId, { active })).toMatchObject({ active });
}

/** Facts of the plans and returns in the project's log, by type and the row they publish. */
async function planFacts(): Promise<string[]> {
  return (await database!.pool.query<{ fact: string }>(
    `SELECT event_type || ':' || COALESCE(refs->>'planId', refs->>'reentryId') AS fact FROM project_events
     WHERE project_id = $1 AND event_type IN ('review_plan_versioned', 'review_reentry_recorded') ORDER BY seq`, [projectId],
  )).rows.map(({ fact }) => fact);
}

const planRows = async () => (await database!.pool.query<{ id: string; facts_published_at: Date | null }>(
  'SELECT id, facts_published_at FROM review_plans WHERE account_id = $1 ORDER BY version', [accountId],
)).rows;
const reentryIds = async () => (await database!.pool.query<{ id: string }>('SELECT id FROM review_reentries WHERE account_id = $1', [accountId])).rows.map(({ id }) => id);
const deliveries = async () => Number((await database!.pool.query<{ n: number }>('SELECT count(*)::int AS n FROM reminder_deliveries WHERE account_id = $1', [accountId])).rows[0]!.n);

/** Runs `body` while another transaction holds a deactivation not yet committed, then commits it; `body` must wait for the commit. */
async function againstPendingDeactivation<T>(body: () => Promise<T>): Promise<T> {
  const holder = await database!.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [accountId, at(31, 9)]);
    const holderPid = (await holder.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
    let settled = false;
    const running = body().finally(() => { settled = true; });
    // The body is blocked on the account row: it waits on the lock of this transaction, and neither finishes nor writes while the
    // deactivation is open.
    await expect.poll(async () => (await database!.pool.query(
      'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND $1::int = ANY(pg_blocking_pids(pid))', [holderPid],
    )).rowCount).toBeGreaterThan(0);
    expect(settled).toBe(false);
    await holder.query('COMMIT');
    return await running;
  } catch (error) {
    await holder.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    holder.release();
  }
}

describe('V12: a check right before the effect stops the work prepared before a deactivation', () => {
  // The learner is prepared by the first test that runs (polling is not allowed in hooks), once for both.
  let enrolled: Promise<void> | undefined;
  const enrol = async (): Promise<void> => {
    provider = providerServer;
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (!address || typeof address === 'string') throw new Error('Controlled provider did not bind.');
    environment = await createTestEnvironment({ startWeb: true, startWorker: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    const adminJar: Jar = { cookie: '' };
    admin = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith(adminJar) });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: ADMIN_EMAIL, password: PASSWORD, birthYear: 1990 });
    await environment.runCli(['credentials', 'set-instance', '--kind', 'provider_endpoint', '--provider', 'openai-compatible', '--secret-stdin'], `http://127.0.0.1:${address.port}/v1\n`);
    const credentials = JSON.parse(await environment.runCli(['credentials', 'list-instance'])) as { credentialId: string; kind: string }[];
    const endpointCredentialId = credentials.find(({ kind }) => kind === 'provider_endpoint')!.credentialId;
    for (const [role, model] of [['roadmap_generator', 'roadmap'], ['exercise_generator', 'generator'], ['solver', 'solver'], ['reviewer', 'reviewer']] as const) {
      await admin.configureModel({ role, provider: 'openai-compatible', api: 'openai-completions', accessMode: 'local', model, endpointCredentialId, apiKeyCredentialId: null, parameters: {} });
    }

    // A learner who learned both targets at DAY0 and opted in to the email reminder at 09:00 UTC.
    accountId = (await admin.createAccount({ email: EMAIL, password: PASSWORD, birthYear: 1995 })).accountId;
    const client = new MentatClient({ baseUrl: environment.baseUrl!, fetch: fetchWith({ cookie: '' }) });
    await client.login({ identifier: EMAIL, password: PASSWORD });
    for (const disclosure of await client.getProviderDisclosures()) await client.acknowledgeProviderDisclosure({ role: disclosure.role, disclosureId: disclosure.disclosureId });
    projectId = (await client.createProject({ commandId: newCommandId(), topic: 'Join', goal: { expectedKnowledge: 'Join', expectedCapabilities: 'Scrivere query' } })).projectId;
    await expect.poll(async () => (await client.getProject(projectId)).status, { timeout: 60_000 }).toBe('ready');
    await client.confirmPerformances(projectId, { commandId: newCommandId(), expectedVersion: 0, performances: [{ id: performanceId, statement: 'Scrivere query' }] });
    await client.generateRoadmap(projectId, { commandId: newCommandId(), expectedPerformanceVersion: 1 });
    await expect.poll(async () => (await client.getProject(projectId)).roadmap?.status, { timeout: 60_000 }).toBe('proposed');
    await client.approveRoadmap(projectId, { commandId: newCommandId(), expectedVersion: (await client.getProject(projectId)).roadmap!.version });
    const preparations: AcceptedReceipt[] = [];
    for (const targetId of TARGET_IDS) preparations.push(await client.prepareExercise(projectId, { commandId: newCommandId(), targetId, level: 2 }));
    await expect.poll(async () => {
      const snapshot = await client.getProject(projectId);
      return preparations.every(({ workId }) => snapshot.exercisePreparations?.find((entry) => entry.workId === workId)?.status === 'admitted');
    }, { timeout: 120_000 }).toBe(true);
    await client.activateSession(projectId, { commandId: newCommandId(), expectedActivationVersion: 0, nodeId: 'joins' });
    for (const targetId of TARGET_IDS) {
      // The learner already passed the target at level 1: the study exercise is the level-2 recall item.
      await seedStudyPass(environment!.databaseUrl, { projectId, targetId, at: now });
      const exerciseId = await administeredExerciseId(client, projectId, { commandId: newCommandId(), targetId });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('awaiting_answer');
      await client.submitExerciseAnswer(projectId, { commandId: newCommandId(), exerciseId, answer: { kind: 'answer', response: { type: 'completion', answers: [{ spaceId: 's1', value: 'LEFT JOIN' }] } } });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('difficulty_pending');
      await client.closeExerciseDifficulty(projectId, { commandId: newCommandId(), exerciseId, choice: 'effortful' });
      await expect.poll(async () => (await client.getExercise(projectId, exerciseId)).phase, { timeout: 60_000 }).toBe('evaluated');
    }
    await database.pool.query('UPDATE accounts SET email_verified_at = $2 WHERE id = $1', [accountId, now]);
    expect((await setReminderPreferences(database.pool, { accountId, commandId: newCommandId(), enabled: true, channel: 'email', localTime: '09:00', timeZone: 'UTC', services, now })).kind)
      .toBe('completed');
  };

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
    if (provider?.listening) {
      const closed = once(provider, 'close');
      provider.close();
      await closed;
    }
  }, 60_000);

  it('a plan computed before the deactivation is published only after the reactivation; none is computed while suspended', async () => {
    await (enrolled ??= enrol());
    expect(await planRows()).toEqual([]);
    // Day 30: a plan (a return, after 30 days without study) is computed and committed; its facts are not yet published.
    const pool = database!.pool;
    const prepared = await pool.connect();
    try {
      await prepared.query('BEGIN');
      expect(await ensureReviewPlanInTransaction(prepared, { accountId, now: at(30, 8), settings })).toBe(1);
      await prepared.query('COMMIT');
    } finally {
      prepared.release();
    }
    const [plan] = await planRows();
    const reentries = await reentryIds();
    expect(reentries).toHaveLength(1);

    await setActive(false);
    await publishReviewPlanFacts(pool, accountId, at(30, 8));
    expect(await planFacts()).toEqual([]);
    expect((await planRows()).map(({ facts_published_at }) => facts_published_at)).toEqual([null]);

    // While suspended, nobody (a Tutor turn, a job) gets a plan: no version, no return, no fact, on any day.
    for (const day of [30, 31, 32]) expect(await ensureReviewPlan(pool, { accountId, now: at(day, 8), settings })).toBe(1);
    expect((await planRows()).map(({ id }) => id)).toEqual([plan!.id]);
    expect(await reentryIds()).toEqual(reentries);
    expect(await planFacts()).toEqual([]);

    // A plan asked while a deactivation is still open waits for it, then computes and publishes nothing.
    await setActive(true);
    expect(await againstPendingDeactivation(() => ensureReviewPlan(pool, { accountId, now: at(31, 9), settings }))).toBe(1);
    expect((await planRows()).map(({ id }) => id)).toEqual([plan!.id]);
    expect(await planFacts()).toEqual([]);

    // Reactivated: the first read publishes what was left, as it was computed, before anything new.
    await setActive(true);
    await publishReviewPlanFacts(pool, accountId, at(33, 7));
    expect(await planFacts()).toEqual([`review_reentry_recorded:${reentries[0]}`, `review_plan_versioned:${plan!.id}`]);
    const published = (await pool.query<{ data: { planDay: string; calculatedAt: string } }>(
      "SELECT data FROM project_events WHERE project_id = $1 AND event_type = 'review_plan_versioned'", [projectId],
    )).rows[0]!.data;
    expect(published).toMatchObject({ planDay: '2026-02-04', calculatedAt: at(30, 8).toISOString() });
  }, 720_000);

  it('a reminder job that reaches its claim after the deactivation claims and sends nothing', async () => {
    await (enrolled ??= enrol());
    const pool = database!.pool;
    await setActive(true);
    // Due at 09:05 and checked by a job before the deactivation, which then waits for a slot to claim it.
    expect((await checkReminder(pool, { accountId, now: at(35, 9, 5), services, limits })).send).toBe(true);
    expect(await deliveries()).toBe(0);

    await setActive(false);
    const suspended = await claimReminder(pool, { accountId, now: at(35, 9, 5), services, limits });
    expect(suspended).toEqual({ decision: { send: false, reason: 'account_inactive' }, claimed: null });
    expect(await deliveries()).toBe(0);

    // A claim racing an open deactivation waits for it and claims nothing.
    await setActive(true);
    const raced = await againstPendingDeactivation(() => claimReminder(pool, { accountId, now: at(36, 9, 5), services, limits }));
    expect(raced).toEqual({ decision: { send: false, reason: 'account_inactive' }, claimed: null });
    expect(await deliveries()).toBe(0);

    // Reactivated, the same preferences claim the day's reminder again.
    await setActive(true);
    expect((await claimReminder(pool, { accountId, now: at(37, 9, 5), services, limits })).claimed).not.toBeNull();
    expect(await deliveries()).toBe(1);
  }, 720_000);
});

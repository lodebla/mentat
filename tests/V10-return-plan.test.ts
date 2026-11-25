import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase, type DatabaseConnection } from '../packages/db/src/index';
import { MentatClient, newCommandId } from '../packages/sdk/src/index';
import { createBootstrapCode, createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

// V10 beyond the acceptance: a history from before V10 reads, the box is shown once even when left unanswered, the plan's text lives in
// one row only (the command log keeps a keyed fingerprint of the current plan only) and goes with `mentat erase --return-plan` or the
// account, the text is refused with control characters, and concurrent choices agree. Histories are written as earlier versions wrote
// them (no V10 row).

const PASSWORD = 'a-long-v10-history-password';
const FIRST_PLAN = 'bevo il primo caffe zx81';
const EDITED_PLAN = 'chiudo la riunione delle nove qw42';
const now = new Date('2026-03-04T05:06:07.000Z');

let environment: TestEnvironment;
let database: DatabaseConnection;

type View = { prompt: boolean; decision: 'saved' | 'declined' | null; returnPlan: { text: string; updatedAt: string } | null };

async function account(email: string): Promise<{ accountId: string; cookie: string }> {
  const { accountId } = JSON.parse(await environment.runCli(['create-test-account', '--email', email, '--password', PASSWORD, '--birth-year', '1990', '--json'])) as { accountId: string };
  const login = await fetch(`${environment.baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier: email, password: PASSWORD }),
  });
  expect(login.status, environment.logs).toBe(200);
  return { accountId, cookie: login.headers.get('set-cookie')?.split(';', 1)[0] ?? '' };
}

/** A project and a session as written before V10: no choice about the plan is stored. */
async function sessionBeforeV10(accountId: string, kind: 'study' | 'review'): Promise<void> {
  const projectId = randomUUID();
  await database.pool.query(
    "INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Storico', 'ready', $3, $3)", [projectId, accountId, now],
  );
  await database.pool.query(
    `INSERT INTO learning_sessions (id, account_id, project_id, node_id, status, activation_version, started_at, activated_at, kind)
     VALUES ($1, $2, $3, 'joins', 'active', 1, $4, $4, $5)`,
    [randomUUID(), accountId, projectId, now, kind],
  );
}

async function get<T>(cookie: string, path: string): Promise<T> {
  const response = await fetch(`${environment.baseUrl}${path}`, { headers: { cookie } });
  expect(response.status).toBe(200);
  return await response.json() as T;
}

function command(cookie: string, name: string, body: object): Promise<Response> {
  return fetch(`${environment.baseUrl}/api/commands/${name}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
}

/** Every stored value (any schema, any text-like column) that contains `needle`, as `schema.table.column`. */
async function storedCopies(needle: string): Promise<string[]> {
  const columns = await database.pool.query<{ table_schema: string; table_name: string; column_name: string }>(
    `SELECT c.table_schema, c.table_name, c.column_name FROM information_schema.columns c
     JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name AND t.table_type = 'BASE TABLE'
     WHERE c.table_schema NOT IN ('pg_catalog', 'information_schema') AND c.data_type IN ('text', 'character varying', 'json', 'jsonb', 'ARRAY', 'bytea')`,
  );
  const found: string[] = [];
  for (const { table_schema: schema, table_name: table, column_name: column } of columns.rows) {
    const { rows } = await database.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM "${schema}"."${table}" WHERE strpos("${column}"::text, $1) > 0`, [needle],
    );
    if (rows[0]!.count > 0) found.push(`${schema}.${table}.${column}`);
  }
  return found;
}

describe('V10: the «se… allora» plan on earlier histories, under erasure and under concurrent choices', () => {
  beforeAll(async () => {
    environment = await createTestEnvironment({ startWeb: true, clock: { now: () => now } });
    database = createDatabase(environment.databaseUrl);
    // Test accounts need the instance administrator first.
    const admin = new MentatClient({ baseUrl: environment.baseUrl! });
    await admin.bootstrap({ code: await createBootstrapCode(environment), email: 'v10-admin@example.test', password: PASSWORD, birthYear: 1990 });
  }, 120_000);

  afterAll(async () => {
    await database?.pool.end();
    await environment?.close();
  }, 60_000);

  it('reads a history from before V10: asked once at the next study session, never for a review session alone', async () => {
    const studied = await account('v10-history-study@example.test');
    const reviewed = await account('v10-history-review@example.test');
    const fresh = await account('v10-history-fresh@example.test');
    await sessionBeforeV10(studied.accountId, 'study');
    await sessionBeforeV10(reviewed.accountId, 'review');

    expect(await get<View>(studied.cookie, '/api/account/return-plan')).toEqual({ prompt: true, decision: null, returnPlan: null });
    expect(await get<View>(reviewed.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: null, returnPlan: null });
    expect(await get<View>(fresh.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: null, returnPlan: null });
    expect((await get<{ returnPlan: unknown }>(studied.cookie, '/api/review-plan')).returnPlan).toBeNull();
    expect((await get<{ enabled: boolean }>(studied.cookie, '/api/account/reminder-preferences')).enabled).toBe(false);

    // Nothing to erase for a learner who never chose: the state stays as it was, the question still due.
    await expect(environment.runCli(['erase', '--return-plan', studied.accountId])).rejects.toThrow(/Nessun piano «se… allora» salvato/);
    expect(await get<View>(studied.cookie, '/api/account/return-plan')).toEqual({ prompt: true, decision: null, returnPlan: null });

    // Shown once and left unanswered: not asked again, not in a later session of another project either; no choice is invented.
    const shown = await command(studied.cookie, 'present_return_plan', { commandId: newCommandId() });
    expect(await shown.json()).toMatchObject({ status: 'completed', presented: true });
    expect(await (await command(studied.cookie, 'present_return_plan', { commandId: newCommandId() })).json()).toMatchObject({ presented: false });
    await sessionBeforeV10(studied.accountId, 'study');
    expect(await get<View>(studied.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: null, returnPlan: null });
    // A presentation without a study session is not one: the box was never due.
    expect(await (await command(fresh.cookie, 'present_return_plan', { commandId: newCommandId() })).json()).toMatchObject({ presented: false });
    await sessionBeforeV10(fresh.accountId, 'study');
    expect(await get<View>(fresh.cookie, '/api/account/return-plan')).toEqual({ prompt: true, decision: null, returnPlan: null });
    // The box already on screen still takes «Non ora».
    expect((await command(studied.cookie, 'decline_return_plan', { commandId: newCommandId() })).status).toBe(200);
    expect(await get<View>(studied.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: 'declined', returnPlan: null });
  }, 120_000);

  it('keeps the text in the learner row only, and removes it with `mentat erase --return-plan` and with the account', async () => {
    const learner = await account('v10-erase@example.test');
    await sessionBeforeV10(learner.accountId, 'study');
    const first = { commandId: newCommandId(), text: FIRST_PLAN };
    expect((await command(learner.cookie, 'save_return_plan', first)).status).toBe(200);
    expect((await command(learner.cookie, 'save_return_plan', { commandId: newCommandId(), text: `  ${EDITED_PLAN} ` })).status).toBe(200);
    expect(await get<View>(learner.cookie, '/api/account/return-plan')).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: EDITED_PLAN } });

    // The edited plan replaced the first one; neither the command log nor anything else keeps a copy.
    expect(await storedCopies(FIRST_PLAN)).toEqual([]);
    expect(await storedCopies(EDITED_PLAN)).toEqual(['public.learner_return_plans.plan_text']);
    // Only the current plan keeps a fingerprint in the command log, keyed by the instance: not a plain hash a dictionary reverses.
    const fingerprints = (await database.pool.query<{ payload: { text?: string; replaced?: boolean } }>(
      "SELECT payload FROM learner_commands WHERE account_id = $1 AND command_type = 'save_return_plan' ORDER BY command_id", [learner.accountId],
    )).rows.map(({ payload }) => payload);
    expect(fingerprints).toHaveLength(2);
    expect(fingerprints[0]).toEqual({ replaced: true });
    expect(fingerprints[1]!.text).toMatch(/^[0-9a-f]{64}$/);
    for (const plain of [FIRST_PLAN, EDITED_PLAN, `  ${EDITED_PLAN} `]) expect(fingerprints[1]!.text).not.toBe(createHash('sha256').update(plain).digest('hex'));
    // A late retry of the replaced command is refused: it would bring the first plan back.
    expect((await command(learner.cookie, 'save_return_plan', first)).status).toBe(409);

    expect((await environment.runCli(['erase', '--return-plan', learner.accountId])).trim()).toBe('Return plan erased.');
    await expect(environment.runCli(['erase', '--return-plan', learner.accountId])).rejects.toThrow(/Nessun piano «se… allora» salvato/);
    expect(await storedCopies(EDITED_PLAN)).toEqual([]);
    expect((await database.pool.query(
      "SELECT 1 FROM learner_commands WHERE account_id = $1 AND command_type = 'save_return_plan' AND payload ? 'text'", [learner.accountId],
    )).rowCount).toBe(0);
    // No choice is invented and the question is not asked again; «Oggi» loses its line; a late retry does not bring the text back.
    expect(await get<View>(learner.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: null, returnPlan: null });
    expect((await get<{ returnPlan: unknown }>(learner.cookie, '/api/review-plan')).returnPlan).toBeNull();
    expect((await command(learner.cookie, 'save_return_plan', first)).status).toBe(409);
    expect(await storedCopies(FIRST_PLAN)).toEqual([]);
    await expect(environment.runCli(['erase', '--return-plan', randomUUID()])).rejects.toThrow(/Account not found/);

    // The account's removal takes the plan with it.
    const leaving = await account('v10-leaving@example.test');
    expect((await command(leaving.cookie, 'save_return_plan', { commandId: newCommandId(), text: FIRST_PLAN })).status).toBe(200);
    expect(await storedCopies(FIRST_PLAN)).toEqual(['public.learner_return_plans.plan_text']);
    await database.pool.query('DELETE FROM accounts WHERE id = $1', [leaving.accountId]);
    expect(await storedCopies(FIRST_PLAN)).toEqual([]);

    expect(environment.logs).not.toContain(FIRST_PLAN);
    expect(environment.logs).not.toContain(EDITED_PLAN);
  }, 120_000);

  it('lets concurrent choices agree: one «Non ora» wins, a concurrent «Salva» leaves one consistent state', async () => {
    const learner = await account('v10-concurrent@example.test');
    await sessionBeforeV10(learner.accountId, 'study');
    const declines = await Promise.all(Array.from({ length: 4 }, () => command(learner.cookie, 'decline_return_plan', { commandId: newCommandId() })));
    expect(declines.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
    expect(await get<View>(learner.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: 'declined', returnPlan: null });

    const racing = await account('v10-racing@example.test');
    await sessionBeforeV10(racing.accountId, 'study');
    const [saved, declined] = await Promise.all([
      command(racing.cookie, 'save_return_plan', { commandId: newCommandId(), text: EDITED_PLAN }),
      command(racing.cookie, 'decline_return_plan', { commandId: newCommandId() }),
    ]);
    expect(saved.status).toBe(200);
    const view = await get<View>(racing.cookie, '/api/account/return-plan');
    // «Salva» always applies; «Non ora» applies only if it came first, and then «Salva» replaced it.
    expect(view).toMatchObject({ prompt: false, decision: 'saved', returnPlan: { text: EDITED_PLAN } });
    expect([200, 409]).toContain(declined.status);

    // A plan that is too long, blank, or holds a control character or a direction override is refused and leaves nothing.
    const blank = await account('v10-blank@example.test');
    for (const text of ['   ', 'x'.repeat(201), 'finisco\u0000di cenare', 'finisco \u202Eanerec id', 'finisco\u0007di cenare']) {
      expect((await command(blank.cookie, 'save_return_plan', { commandId: newCommandId(), text })).status).toBe(400);
    }
    expect(await get<View>(blank.cookie, '/api/account/return-plan')).toEqual({ prompt: false, decision: null, returnPlan: null });
    // Line breaks and tabs become spaces.
    expect((await command(blank.cookie, 'save_return_plan', { commandId: newCommandId(), text: 'finisco\r\ndi\tcenare\n' })).status).toBe(200);
    expect(await get<View>(blank.cookie, '/api/account/return-plan')).toMatchObject({ decision: 'saved', returnPlan: { text: 'finisco di cenare' } });
  }, 120_000);
});

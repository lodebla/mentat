// F23, at the database boundary: who may cancel and until when (the cancellation/expiry race resolved by `delete_after`), the completion
// in one transaction (a failure leaves everything as it was and the next run completes it), its lock order against a commit holding a
// project, the rows without a foreign key, the administrator's instance decisions kept without the author, and the deletion register,
// append-only until its expiry.
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelAccountDeletion, completeAccountDeletion, completeDueAccountDeletions, createDatabase, expireDeletionLog, readDeletionLog,
  requestAccountDeletion, type DatabaseConnection, type RequestAccountDeletionOutcome,
} from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const NOW = new Date('2026-03-02T10:00:00.000Z');
const DAY = 86_400_000;
const at = (milliseconds: number) => new Date(NOW.getTime() + milliseconds);

let environment: TestEnvironment | undefined;
let database: DatabaseConnection;
// Every connection of the test's pool, until its socket is closed (`pool.end()` resolves before that).
const connectionsClosed: Promise<unknown>[] = [];

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  database = createDatabase(environment.databaseUrl);
  database.pool.on('connect', (client) => { connectionsClosed.push(once(client, 'end')); });
}, 120_000);

afterAll(async () => {
  // Without web and worker the database is dropped right away: wait until every socket is closed (57P01 otherwise).
  await database?.pool.end();
  await Promise.allSettled(connectionsClosed);
  await environment?.close();
}, 60_000);

async function account(options: { admin?: boolean; deactivatedAt?: Date } = {}): Promise<{ id: string; email: string }> {
  const id = randomUUID();
  const email = `${id}@example.test`;
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at, is_admin, deactivated_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [id, email, 'not-a-hash', NOW, options.admin ?? false, options.deactivatedAt ?? null]);
  return { id, email };
}

async function project(accountId: string): Promise<string> {
  const id = randomUUID();
  await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1, $2, 'Topic F23', 'ready', $3, $3)", [id, accountId, NOW]);
  return id;
}

const request = (accountId: string, input: { by?: 'learner' | 'administrator'; immediate?: boolean; commandId?: string; now?: Date } = {}) =>
  requestAccountDeletion(database.pool, {
    accountId, requestedBy: input.by ?? 'learner', commandId: input.commandId ?? newCommandId(), immediate: input.immediate ?? false, graceDays: 7, now: input.now ?? NOW,
  });

const exists = async (accountId: string) => (await database.pool.query('SELECT 1 FROM accounts WHERE id = $1', [accountId])).rowCount === 1;

function requestIdOf(outcome: RequestAccountDeletionOutcome): string {
  if (outcome.kind !== 'accepted') throw new Error(`The deletion was not accepted: ${outcome.kind}`);
  return outcome.requestId;
}

describe('F23 account deletion (database)', () => {
  it('blocks at once, replays the same command, lets only the requester cancel and only before the deadline', async () => {
    const ada = await account();
    await database.pool.query('INSERT INTO sessions (account_id, token_hash, issued_at, expires_at, last_used_at) VALUES ($1, $2, $3, $4, $3)',
      [ada.id, randomUUID(), NOW, at(DAY)]);
    const commandId = newCommandId();
    const accepted = await request(ada.id, { commandId });
    expect(accepted).toEqual({ kind: 'accepted', requestId: expect.any(String), deleteAfter: at(7 * DAY) });
    expect(await request(ada.id, { commandId })).toEqual(accepted);
    expect(await request(ada.id)).toEqual({ kind: 'already_requested' });
    const blocked = (await database.pool.query<{ deactivated_at: Date | null; live: number }>(
      'SELECT deactivated_at, (SELECT count(*)::int FROM sessions WHERE account_id = $1 AND revoked_at IS NULL) AS live FROM accounts WHERE id = $1', [ada.id])).rows[0]!;
    expect(blocked).toEqual({ deactivated_at: NOW, live: 0 });

    expect(await cancelAccountDeletion(database.pool, { accountId: ada.id, by: 'administrator', now: at(DAY) })).toEqual({ kind: 'forbidden' });
    // The race between a cancellation and the end of the grace period has one answer: at the deadline the completion owns the request.
    expect(await cancelAccountDeletion(database.pool, { accountId: ada.id, by: 'learner', now: at(7 * DAY) })).toEqual({ kind: 'due' });
    expect(await cancelAccountDeletion(database.pool, { accountId: ada.id, by: 'learner', now: at(7 * DAY - 1) })).toEqual({ kind: 'cancelled', requestId: expect.any(String) });
    expect((await database.pool.query('SELECT deactivated_at FROM accounts WHERE id = $1', [ada.id])).rows[0]).toEqual({ deactivated_at: null });
    expect(await completeAccountDeletion(database.pool, { requestId: requestIdOf(accepted), now: at(8 * DAY) })).toBeNull();
    expect(await exists(ada.id)).toBe(true);

    // An account the administrator had deactivated stays deactivated after the cancellation.
    const bruno = await account({ deactivatedAt: at(-DAY) });
    await request(bruno.id, { by: 'administrator' });
    expect((await cancelAccountDeletion(database.pool, { accountId: bruno.id, by: 'administrator', now: at(DAY) })).kind).toBe('cancelled');
    expect((await database.pool.query('SELECT deactivated_at FROM accounts WHERE id = $1', [bruno.id])).rows[0]).toEqual({ deactivated_at: at(-DAY) });
    // «Cancella subito» cannot be cancelled.
    const cara = await account();
    expect(await request(cara.id, { immediate: true })).toEqual({ kind: 'accepted', requestId: expect.any(String), deleteAfter: null });
    expect(await cancelAccountDeletion(database.pool, { accountId: cara.id, by: 'learner', now: NOW })).toEqual({ kind: 'due' });
    await completeDueAccountDeletions(database.pool, NOW);
    expect(await exists(cara.id)).toBe(false);
  });

  it('completes in one transaction: a failure leaves account and request, the next run removes rows without a foreign key too', async () => {
    const admin = await account({ admin: true });
    const ada = await account();
    const projectId = await project(ada.id);
    await database.pool.query(
      "INSERT INTO object_lifecycle_events (project_id, object_type, object_id, transition, command_id, occurred_at) VALUES ($1, 'project', $4, 'archived', $2, $3)",
      [projectId, randomUUID(), NOW, projectId]);
    await database.pool.query('INSERT INTO auth_rate_limits (key_hash, window_started_at, attempts) VALUES ($1, $2, 1)',
      [createHash('sha256').update(ada.email).digest('hex'), NOW]);
    // An instance decision the administrator authored outlives them, without the author.
    const decisionId = randomUUID();
    await database.pool.query("INSERT INTO telemetry_decisions (id, scope, level, enabled, information_version, decided_at, author_account_id) VALUES ($1, 'instance', 'diagnostics', true, 'v1', $2, $3)",
      [decisionId, NOW, admin.id]);
    const adaRequest = await request(ada.id, { immediate: true });
    const adminRequest = await request(admin.id, { immediate: true });

    await database.pool.query(`CREATE FUNCTION f23_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'f23 injected failure'; END $$`);
    await database.pool.query('CREATE TRIGGER f23_refuse BEFORE DELETE ON accounts FOR EACH ROW EXECUTE FUNCTION f23_refuse()');
    try {
      await expect(completeAccountDeletion(database.pool, { requestId: requestIdOf(adaRequest), now: NOW })).rejects.toThrow(/f23 injected failure/);
    } finally {
      await database.pool.query('DROP TRIGGER f23_refuse ON accounts');
      await database.pool.query('DROP FUNCTION f23_refuse()');
    }
    expect(await exists(ada.id)).toBe(true);
    expect((await database.pool.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [ada.id])).rowCount).toBe(1);
    expect((await database.pool.query('SELECT 1 FROM object_lifecycle_events WHERE project_id = $1', [projectId])).rowCount).toBe(1);
    expect((await readDeletionLog(database.pool)).filter(({ kind, objectId }) => kind === 'account_deletion_completed' && objectId === requestIdOf(adaRequest))).toEqual([]);

    await completeDueAccountDeletions(database.pool, NOW);
    expect(await exists(ada.id)).toBe(false);
    expect(await exists(admin.id)).toBe(false);
    expect((await database.pool.query('SELECT 1 FROM object_lifecycle_events WHERE project_id = $1', [projectId])).rowCount).toBe(0);
    expect((await database.pool.query('SELECT 1 FROM auth_rate_limits WHERE key_hash = $1', [createHash('sha256').update(ada.email).digest('hex')])).rowCount).toBe(0);
    expect((await database.pool.query('SELECT author_account_id FROM telemetry_decisions WHERE id = $1', [decisionId])).rows).toEqual([{ author_account_id: null }]);
    const completed = (await readDeletionLog(database.pool)).filter(({ kind }) => kind === 'account_deletion_completed').map(({ objectId }) => objectId);
    expect(completed).toEqual(expect.arrayContaining([requestIdOf(adaRequest), requestIdOf(adminRequest)]));
    expect(JSON.stringify(await readDeletionLog(database.pool))).not.toContain(ada.id);
  });

  it('takes the account after the projects, so a commit holding a project and then the account does not deadlock with it', async () => {
    const ada = await account();
    const projectId = await project(ada.id);
    const accepted = await request(ada.id, { immediate: true });
    const commit = await database.pool.connect();
    try {
      await commit.query('BEGIN');
      await commit.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [projectId]);
      const completion = completeAccountDeletion(database.pool, { requestId: requestIdOf(accepted), now: NOW });
      await delay(300);
      // The commit, as every commit of a work, takes the account after its project: the completion is still waiting for the project.
      await commit.query('SELECT 1 FROM accounts WHERE id = $1 FOR SHARE', [ada.id]);
      expect((await commit.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [ada.id])).rowCount).toBe(1);
      await commit.query('COMMIT');
      expect(await completion).toEqual({ importWorkIds: [] });
    } finally {
      commit.release();
    }
    expect(await exists(ada.id)).toBe(false);
  });

  it('keeps the register append-only; entries expire after the backups horizon plus the grace period', async () => {
    const ada = await account();
    await request(ada.id, { now: at(-200 * DAY) });
    await expect(database.pool.query('DELETE FROM deletion_events')).rejects.toThrow();
    await expect(database.pool.query("UPDATE deletion_events SET occurred_at = $1", [NOW])).rejects.toThrow();
    const before = (await readDeletionLog(database.pool)).length;
    // 200 days > 90 + 7: only that entry goes.
    expect(await expireDeletionLog(database.pool, { now: NOW, graceDays: 7 })).toBe(1);
    expect((await readDeletionLog(database.pool)).length).toBe(before - 1);
    expect(await expireDeletionLog(database.pool, { now: NOW, graceDays: 7 })).toBe(0);
  });

  it('a request that always fails waits longer and longer and never holds the requests after it', async () => {
    // Review L4: 20 requests (one sweep's batch) that always fail, due before a sound one.
    const failing = await Promise.all(Array.from({ length: 20 }, () => account()));
    for (const { id } of failing) await database.pool.query("UPDATE accounts SET password_hash = 'f23-fail' WHERE id = $1", [id]);
    const sound = await account();
    await database.pool.query(`CREATE FUNCTION f23_refuse_marked() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF OLD.password_hash = 'f23-fail' THEN RAISE EXCEPTION 'f23 permanent failure'; END IF; RETURN OLD; END $$`);
    await database.pool.query('CREATE TRIGGER f23_refuse_marked BEFORE DELETE ON accounts FOR EACH ROW EXECUTE FUNCTION f23_refuse_marked()');
    try {
      for (const { id } of failing) await request(id, { immediate: true, now: at(-DAY) });
      await request(sound.id, { immediate: true });
      const failures = async () => (await database.pool.query<{ failures: number; next_attempt_at: Date | null }>(
        'SELECT failures, next_attempt_at FROM account_deletion_requests WHERE account_id = $1', [failing[0]!.id])).rows[0];
      await completeDueAccountDeletions(database.pool, NOW);
      expect(await exists(sound.id)).toBe(true);
      expect(await failures()).toEqual({ failures: 1, next_attempt_at: at(2_000) });
      // The same run again: the failed ones wait, the sound one is reached.
      await completeDueAccountDeletions(database.pool, NOW);
      expect(await exists(sound.id)).toBe(false);
      expect(await failures()).toEqual({ failures: 1, next_attempt_at: at(2_000) });
      await completeDueAccountDeletions(database.pool, at(2_000));
      expect(await failures()).toEqual({ failures: 2, next_attempt_at: at(6_000) });
    } finally {
      await database.pool.query('DROP TRIGGER f23_refuse_marked ON accounts');
      await database.pool.query('DROP FUNCTION f23_refuse_marked()');
    }
    await completeDueAccountDeletions(database.pool, at(DAY));
    for (const { id } of failing) expect(await exists(id)).toBe(false);
  });

  it('removes the Reviewer results on reference cases drawn from the account, keeps the others', async () => {
    // Review M3/L6: `reviewer_reference_results` names the case without a foreign key.
    const ada = await account();
    const other = await account();
    const adaCase = randomUUID();
    const otherCase = randomUUID();
    for (const [caseId, accountId] of [[adaCase, ada.id], [otherCase, other.id]] as const) {
      await database.pool.query("INSERT INTO reference_cases (id, source, account_id, prepared, admitted_at) VALUES ($1, 'prepared', $2, $3, $4)",
        [caseId, accountId, { f23: caseId }, NOW]);
    }
    const verificationId = randomUUID();
    const client = await database.pool.connect();
    try {
      // The verification itself is not needed here: its foreign key is set aside for this insert only.
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role = 'replica'");
      for (const caseId of [adaCase, otherCase]) {
        await client.query("INSERT INTO reviewer_reference_results (verification_id, case_id, category, human_outcome, reviewer_outcome, status, completed_at) VALUES ($1, $2, 'f23', 'pass', 'pass', 'evaluated', $3)",
          [verificationId, caseId, NOW]);
      }
      await client.query('COMMIT');
    } finally {
      client.release();
    }
    await request(ada.id, { immediate: true });
    await completeDueAccountDeletions(database.pool, at(DAY));
    expect(await exists(ada.id)).toBe(false);
    expect((await database.pool.query('SELECT case_id FROM reviewer_reference_results WHERE verification_id = $1', [verificationId])).rows)
      .toEqual([{ case_id: otherCase }]);
  });
});

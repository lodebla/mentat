// F24, at the CLI boundary without web and worker: `mentat restore` of a dump taken before account deletions applies the register again
// (F23 review M2): an account deleted after the dump is deleted again, found by the digest of its id; a request made after the dump comes
// back with its block; a request cancelled after the dump stays cancelled. A dump of a newer schema is refused without touching anything.
// F24 review: a consent revoked after the dump stays revoked, a personal credential removed stays removed, every session ends; a dump past
// 90 days or a database still in use is refused; the temporary database of an interrupted restore is removed.
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  cancelAccountDeletion, completeAccountDeletion, createDatabase, readDeletionLog, requestAccountDeletion, type DatabaseConnection,
  readNotebook, updateNotebook,
} from '../packages/db/src/index';
import { newCommandId } from '../packages/sdk/src/index';
import { createTestEnvironment, type TestEnvironment } from '../packages/testing/src/index';

const DAY = 86_400_000;
let environment: TestEnvironment | undefined;
let directory = '';

beforeAll(async () => {
  environment = await createTestEnvironment({ startWeb: false, startWorker: false });
  directory = mkdtempSync(join(tmpdir(), 'mentat-f24-register-'));
}, 120_000);

afterAll(async () => {
  await environment?.close();
  if (directory) rmSync(directory, { recursive: true, force: true });
}, 60_000);

/** A pool for one step: `mentat restore` refuses while the active database is in use. */
async function withDatabase<T>(work: (database: DatabaseConnection) => Promise<T>): Promise<T> {
  const database = createDatabase(environment!.databaseUrl, 1);
  try {
    return await work(database);
  } finally {
    await database.pool.end();
  }
}

async function account(database: DatabaseConnection, now: Date): Promise<string> {
  const id = randomUUID();
  await database.pool.query('INSERT INTO accounts (id, email, password_hash, created_at) VALUES ($1, $2, $3, $4)', [id, `${id}@example.test`, 'not-a-hash', now]);
  return id;
}

async function requestId(database: DatabaseConnection, accountId: string, now: Date, immediate: boolean): Promise<string> {
  const outcome = await requestAccountDeletion(database.pool, { accountId, requestedBy: 'learner', commandId: newCommandId(), immediate, graceDays: 7, now });
  if (outcome.kind !== 'accepted') throw new Error(`Not accepted: ${outcome.kind}`);
  return outcome.requestId;
}

describe('F24: restore of a dump taken before account deletions', () => {
  it('deletes again, re-blocks and keeps cancelled what the register says, keeping the register whole', async () => {
    const target = environment!;
    const now = target.clock.now();
    const before = new Date(now.getTime() - DAY);
    // Before the dump: a request still pending (cancelled later) and an immediate one not yet completed (completed later).
    const accounts = await withDatabase(async (database) => {
      const deletedLater = await account(database, before);
      const requestedLater = await account(database, before);
      const cancelledLater = await account(database, before);
      const completedLater = await account(database, before);
      const untouched = await account(database, before);
      const cancelledRequest = await requestId(database, cancelledLater, before, false);
      const completedRequest = await requestId(database, completedLater, before, true);
      return { deletedLater, requestedLater, cancelledLater, completedLater, untouched, cancelledRequest, completedRequest };
    });
    const dump = join(directory, 'before.dump');
    await target.runCli(['dump', '--output', dump]);

    // After the dump.
    const { blockedRequest, logBefore } = await withDatabase(async (database) => {
      const deletedRequest = await requestId(database, accounts.deletedLater, now, true);
      expect(await completeAccountDeletion(database.pool, { requestId: deletedRequest, now })).not.toBeNull();
      expect(await completeAccountDeletion(database.pool, { requestId: accounts.completedRequest, now })).not.toBeNull();
      expect(await cancelAccountDeletion(database.pool, { accountId: accounts.cancelledLater, by: 'learner', now })).toMatchObject({ kind: 'cancelled' });
      const pending = await requestId(database, accounts.requestedLater, now, false);
      return { blockedRequest: pending, logBefore: await readDeletionLog(database.pool) };
    });
    expect(await withDatabase(async (database) => (await database.pool.query('SELECT 1 FROM deletion_events WHERE object_id::text = ANY($1) OR account_digest = ANY($1)', [[accounts.deletedLater]])).rowCount)).toBe(0);

    // A dump of a newer schema is refused and changes nothing.
    const raw = readFileSync(dump);
    const end = raw.indexOf(0x0a, raw.indexOf(0x0a) + 1);
    const header = JSON.parse(raw.subarray(raw.indexOf(0x0a) + 1, end).toString('utf8')) as { schema: string[] };
    const newer = join(directory, 'newer.dump');
    writeFileSync(newer, Buffer.concat([raw.subarray(0, raw.indexOf(0x0a) + 1), Buffer.from(`${JSON.stringify({ ...header, schema: [...header.schema, '9999_F24_future.sql'] })}\n`), raw.subarray(end + 1)]));
    await expect(target.runCli(['restore', '--input', newer, '--json'])).rejects.toThrow(/newer version/);
    expect(await withDatabase(async (database) => (await database.pool.query('SELECT 1 FROM accounts WHERE id = $1', [accounts.deletedLater])).rowCount)).toBe(0);

    const outcome = JSON.parse(await target.runCli(['restore', '--input', dump, '--json'])) as { status: string; applied: Record<string, number> };
    expect(outcome).toMatchObject({ status: 'restored', applied: { accountsDeleted: 2, accountsBlocked: 1, deletionsCancelled: 1 } });

    await withDatabase(async (database) => {
      const present = async (accountId: string) => (await database.pool.query<{ deactivated_at: Date | null }>('SELECT deactivated_at FROM accounts WHERE id = $1', [accountId])).rows[0];
      // Deleted after the dump: deleted again, whether the dump held its request or not.
      expect(await present(accounts.deletedLater)).toBeUndefined();
      expect(await present(accounts.completedLater)).toBeUndefined();
      // Requested after the dump: blocked again, with the same request.
      expect((await present(accounts.requestedLater))?.deactivated_at).not.toBeNull();
      expect((await database.pool.query('SELECT id FROM account_deletion_requests WHERE account_id = $1', [accounts.requestedLater])).rows).toEqual([{ id: blockedRequest }]);
      // Cancelled after the dump: the request of the dump is gone, the block lifted.
      expect((await present(accounts.cancelledLater))?.deactivated_at).toBeNull();
      expect((await database.pool.query('SELECT 1 FROM account_deletion_requests WHERE id = $1', [accounts.cancelledRequest])).rowCount).toBe(0);
      expect((await present(accounts.untouched))?.deactivated_at).toBeNull();
      // The register is whole, and still names no account.
      const logAfter = (await readDeletionLog(database.pool)).map(({ entryId }) => entryId);
      for (const entry of logBefore) expect(logAfter, entry.kind).toContain(entry.entryId);
      expect((await database.pool.query("SELECT 1 FROM deletion_events t WHERE t::text LIKE $1", [`%${accounts.deletedLater}%`])).rowCount).toBe(0);
    });
  }, 300_000);

  it('keeps a consent revoked, a personal credential removed and every session ended; refuses old dumps and services in use; removes the leftovers of an interrupted restore', async () => {
    // F24 review H1, H2, M1, M2, M3.
    const target = environment!;
    const now = target.clock.now();
    const before = new Date(now.getTime() - DAY);
    const activeName = decodeURIComponent(new URL(target.databaseUrl).pathname.slice(1));
    const temporaryPrefix = `mentat_restore_${createHash('sha256').update(activeName).digest('hex').slice(0, 16)}_`;
    const maintenanceUrl = (() => { const url = new URL(target.databaseUrl); url.pathname = '/postgres'; return url.toString(); })();
    const withMaintenance = async <T>(work: (database: DatabaseConnection) => Promise<T>): Promise<T> => {
      const database = createDatabase(maintenanceUrl, 1);
      try {
        return await work(database);
      } finally {
        await database.pool.end();
      }
    };
    const leftovers = () => withMaintenance(async (database) => (await database.pool.query<{ datname: string }>(
      'SELECT datname FROM pg_database WHERE starts_with(datname, $1)', [temporaryPrefix])).rows.map(({ datname }) => datname));

    // Before the dump: Contenuti on, an unsent copy, a Git token, a session.
    const { learner, copyId, credentialId } = await withDatabase(async (database) => {
      const learner = await account(database, before);
      const projectId = randomUUID();
      await database.pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1,$2,'Web','ready',$3,$3)", [projectId, learner, before]);
      await database.pool.query("INSERT INTO project_web_search (project_id, provider, public_terms, version) VALUES ($1,'https://motore.example.org','biologia',1)", [projectId]);
      await database.pool.query(
        `INSERT INTO telemetry_decisions (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
         VALUES ($1, 'account', $2, $2, 'content', true, 'https://collector.example.test', 'v1', $3)`, [randomUUID(), learner, before]);
      const copyId = randomUUID();
      await database.pool.query(
        `INSERT INTO content_telemetry_copies (id, account_id, project_id, source_kind, source_id, source_seq, category, record, collected_at, expires_at)
         VALUES ($1, $2, $3, 'tutor_entry', $4, 1, 'transcript', '{"text":"F24 COPIA REVOCATA"}', $5, $6)`,
        [copyId, learner, randomUUID(), randomUUID(), before, new Date(now.getTime() + 30 * DAY)]);
      const credentialId = randomUUID();
      await database.pool.query(
        `INSERT INTO secret_credentials (id, owner_kind, account_id, kind, provider, source_id, source_origin, last_four, linked_at, key_id, ciphertext)
         VALUES ($1, 'account', $2, 'git_token', 'git', $3, 'https://git.example.test', 'abcd', $4, 'f24-key', 'f24-ciphertext')`,
        [credentialId, learner, randomUUID(), before]);
      await database.pool.query('INSERT INTO sessions (token_hash, account_id, issued_at, expires_at, last_used_at) VALUES ($1, $2, $3, $4, $3)',
        [`f24-${randomUUID()}`, learner, before, new Date(now.getTime() + DAY)]);
      return { learner, copyId, credentialId };
    });
    const dump = join(directory, 'consent.dump');
    await target.runCli(['dump', '--output', dump]);

    // After the dump: the consent revoked (the copy withdrawn as the worker does), the token disconnected.
    await withDatabase(async (database) => {
      await database.pool.query(
        `INSERT INTO telemetry_decisions (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
         VALUES ($1, 'account', $2, $2, 'content', false, 'https://collector.example.test', 'v1', $3)`, [randomUUID(), learner, now]);
      await database.pool.query(
        "UPDATE content_telemetry_copies SET record = NULL, category = NULL, withdrawn_at = $2, withdrawn_reason = 'revoked' WHERE id = $1", [copyId, now]);
      await database.pool.query('DELETE FROM secret_credentials WHERE id = $1', [credentialId]);
      expect((await database.pool.query("SELECT 1 FROM deletion_events WHERE object_type = 'personal_credential' AND object_id = $1", [credentialId])).rowCount).toBe(1);
    });

    // A dump past the 90-day horizon is refused, whatever its content.
    const raw = readFileSync(dump);
    const end = raw.indexOf(0x0a, raw.indexOf(0x0a) + 1);
    const header = JSON.parse(raw.subarray(raw.indexOf(0x0a) + 1, end).toString('utf8')) as { createdAt: string };
    const old = join(directory, 'old.dump');
    writeFileSync(old, Buffer.concat([raw.subarray(0, raw.indexOf(0x0a) + 1),
      Buffer.from(`${JSON.stringify({ ...header, createdAt: new Date(now.getTime() - 90 * DAY).toISOString() })}\n`), raw.subarray(end + 1)]));
    await expect(target.runCli(['restore', '--input', old, '--json'])).rejects.toThrow(/90-day backup horizon/);
    await expect(target.runCli(['restore', '--input', dump, '--latest-backup', old, '--json'])).rejects.toThrow(/90-day backup horizon/);

    // A service still connected at the start: refused before anything is created.
    await withDatabase(async (database) => {
      const service = await database.pool.connect();
      try {
        await expect(target.runCli(['restore', '--input', dump, '--json'])).rejects.toThrow(/still in use/);
      } finally {
        service.release();
      }
    });
    expect(await leftovers()).toEqual([]);

    // An interrupted restore left its temporary database: the next restore removes it.
    await withMaintenance(async (database) => { await database.pool.query(`CREATE DATABASE "${temporaryPrefix}interrupted"`); });
    const outcome = JSON.parse(await target.runCli(['restore', '--input', dump, '--json'])) as { status: string; applied: Record<string, number> };
    expect(outcome.status).toBe('restored');
    expect(outcome.applied.telemetryDecisionsRestored).toBeGreaterThanOrEqual(1);
    expect(outcome.applied.credentialsRemoved).toBe(1);
    expect(await leftovers()).toEqual([]);

    await withDatabase(async (database) => {
      expect((await database.pool.query('SELECT w.provider, w.public_terms, w.version FROM project_web_search w JOIN projects p ON p.id=w.project_id WHERE p.account_id=$1', [learner])).rows)
        .toEqual([{ provider: null, public_terms: null, version: 2 }]);
      // The revocation holds: Contenuti off, the copy a marker without content that never leaves.
      expect((await database.pool.query<{ enabled: boolean }>(
        `SELECT enabled FROM telemetry_decisions WHERE scope = 'account' AND account_id = $1 AND level = 'content'
         ORDER BY decided_at DESC, decision_order DESC LIMIT 1`, [learner])).rows).toEqual([{ enabled: false }]);
      expect((await database.pool.query('SELECT record, withdrawn_reason, sent_at FROM content_telemetry_copies WHERE id = $1', [copyId])).rows)
        .toEqual([{ record: null, withdrawn_reason: 'revoked', sent_at: null }]);
      expect((await database.pool.query("SELECT 1 FROM content_telemetry_copies t WHERE t::text LIKE '%F24 COPIA REVOCATA%'")).rowCount).toBe(0);
      // The disconnected token stays gone; every session ended.
      expect((await database.pool.query('SELECT 1 FROM secret_credentials WHERE id = $1', [credentialId])).rowCount).toBe(0);
      expect((await database.pool.query('SELECT 1 FROM sessions WHERE revoked_at IS NULL')).rowCount).toBe(0);
    });
  }, 300_000);

  it('non recupera una fonte o una nota eliminata dopo il dump', async () => {
    const target = environment!;
    const now = target.clock.now();
    const projectId = randomUUID();
    const extract = async () => { throw new Error('Nessuna importazione prevista'); };
    const { owner, source, other, markId } = await withDatabase(async (database) => {
      const { pool } = database;
      const owner = { projectId, accountId: await account(database, now) };
      await pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1,$2,'Note','ready',$3,$3)", [projectId, owner.accountId, now]);
      const result = await updateNotebook(pool, { ...owner, now, commandId: newCommandId(), change: { action: 'append', markdown: 'Appunto da eliminare' } }, extract);
      expect(result.kind).toBe('completed');
      const other = { ...owner, projectId: randomUUID() };
      await pool.query("INSERT INTO projects (id, account_id, topic, status, created_at, updated_at) VALUES ($1,$2,'Libro','ready',$3,$3)", [other.projectId, owner.accountId, now]);
      await updateNotebook(pool, { ...other, now, commandId: newCommandId(), change: { action: 'append', markdown: 'Testo da mantenere' } }, extract);
      const { sourceId, version } = (await readNotebook(pool, other))!.sources[0]!;
      await updateNotebook(pool, { ...other, now, commandId: newCommandId(), change: { action: 'mark', kind: 'note', note: 'Annotazione da cancellare', passage: { sourceId, version, start: 0, end: 5 } } }, extract);
      return { owner, source: (await readNotebook(pool, owner))!.sources[0]!, other, markId: (await readNotebook(pool, other))!.marks[0]!.markId };
    });
    const dump = join(directory, 'notebook.dump');
    await target.runCli(['dump', '--output', dump]);
    await withDatabase(async ({ pool }) => {
      const result = await updateNotebook(pool, { ...owner, now, commandId: newCommandId(), change: { action: 'remove', sourceId: source.sourceId, version: source.version } }, extract);
      expect(result.kind).toBe('completed');
      expect((await readNotebook(pool, owner))?.sources).toEqual([]);
      await updateNotebook(pool, { ...other, now, commandId: newCommandId(), change: { action: 'unmark', markId } }, extract);
      expect((await readNotebook(pool, other))?.marks).toEqual([]);
    });
    await target.runCli(['restore', '--input', dump, '--json']);
    await withDatabase(async ({ pool }) => {
      expect.soft((await readNotebook(pool, owner))?.sources).toEqual([]);
      expect(await readNotebook(pool, other)).toMatchObject({ marks: [], sources: [{ title: 'Appunti.md' }] });
    });
  }, 120_000);
});

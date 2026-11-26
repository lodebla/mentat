import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { DeletionLogEntry } from '@mentat/contract';
import { withdrawAccountDataExports } from './data-exports';
import { invalidateAccountRepositoryImports } from './repository-imports';
import { lockAccountContents } from './targeted-erasure';
import { requestAccountTelemetryDeletion } from './telemetry-deletion';

/**
 * F23: deletion of an account (§16.10).
 *
 * A request blocks the account at once and in the same transaction: `accounts.deactivated_at` is set, so every gate that already refuses a
 * deactivated account (sessions, login, commands, dispatch and the commits of the works, review plans, reminders, telemetry, exports)
 * refuses it too, and its sessions are revoked. The request row says why and who asked: only that requester may cancel, and only before
 * `delete_after`. At `delete_after` (at once for «Cancella subito») the worker removes the account in ONE transaction, so a crash in the
 * middle leaves everything as it was and the next run starts again.
 *
 * Locks of the completion, in this order: the request row (a cancellation takes it first too), the contents of the account
 * (`mentat.contents.<id>`, first for every erasure of the account), its projects sorted by id, the account row, then the export lock
 * (`mentat.data-export.<id>`). The account row comes after the projects because every commit holding a project takes the account after
 * it (`FOR SHARE`, or the key share of a foreign key); the commands, which take the account before the project, are refused by the
 * block long before the completion.
 */

export type AccountDeletionRequester = 'learner' | 'administrator';

export interface AccountDeletionRequest {
  readonly requestId: string;
  readonly requestedBy: AccountDeletionRequester;
  readonly requestedAt: Date;
  readonly deleteAfter: Date;
  readonly immediate: boolean;
}

export type RequestAccountDeletionOutcome =
  | { readonly kind: 'accepted'; readonly requestId: string; readonly deleteAfter: Date | null; readonly cancelCode: string | null }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_requested' };

export type CancelAccountDeletionOutcome =
  | { readonly kind: 'cancelled'; readonly requestId: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'due' }
  | { readonly kind: 'wrong_code' };

type DeletionLogKind = DeletionLogEntry['kind'];

/** The register keeps an entry for the horizon of the backups (90 days) plus the grace period of an account deletion (§16.10). */
export const DELETION_LOG_BACKUP_HORIZON_DAYS = 90;
const DAY_MS = 86_400_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** Constant-time comparison of a presented cancellation code with the stored hash; a request without a code never matches. */
function sameCancelCode(cancelCode: string, storedHash: string | null): boolean {
  const presented = createHash('sha256').update(cancelCode).digest();
  const stored = Buffer.from(storedHash ?? '', 'hex');
  return stored.length === presented.length && timingSafeEqual(presented, stored);
}

/** F24: how the register names the account of a deletion entry, without its identifier: the sha256 (hex) of the random account id. */
export function accountDigest(accountId: string): string {
  return sha256(accountId.toLowerCase());
}

async function logDeletion(client: PoolClient, kind: DeletionLogKind, objectId: string, accountId: string, now: Date): Promise<void> {
  await client.query(
    `INSERT INTO deletion_events (id, object_type, object_id, occurred_at, account_digest) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (object_type, object_id) DO NOTHING`,
    [randomUUID(), kind, objectId, now, accountDigest(accountId)],
  );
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

/** The pending deletion of an account, if any. */
export async function readAccountDeletion(pool: Pool | PoolClient, accountId: string): Promise<AccountDeletionRequest | null> {
  const row = (await pool.query<{ id: string; requested_by: AccountDeletionRequester; requested_at: Date; delete_after: Date; immediate: boolean }>(
    'SELECT id, requested_by, requested_at, delete_after, immediate FROM account_deletion_requests WHERE account_id = $1', [accountId],
  )).rows[0];
  return row ? { requestId: row.id, requestedBy: row.requested_by, requestedAt: row.requested_at, deleteAfter: row.delete_after, immediate: row.immediate } : null;
}

/**
 * Records the request and blocks the account in one transaction. The account row is taken `FOR UPDATE`: a command already holding it
 * (`FOR SHARE`) finishes first, every later one sees the block. The same `commandId` from the same requester returns the same receipt,
 * without the cancellation code (only its hash is kept, so it is shown once).
 *
 * The learner's own request with a grace period gets a one-time cancellation code: 128 random bits, base64url. With it the cancellation
 * always passes, with no attempt limit (it cannot be guessed): whoever knows the email cannot make the deletion irreversible by using up a
 * limit. The administrator's request is cancelled by the administrator, and «Cancella subito» cannot be cancelled: no code.
 */
export async function requestAccountDeletion(pool: Pool, input: {
  readonly accountId: string; readonly requestedBy: AccountDeletionRequester; readonly commandId: string; readonly immediate: boolean;
  readonly graceDays: number; readonly now: Date;
}): Promise<RequestAccountDeletionOutcome> {
  return inTransaction(pool, async (client) => {
    const account = (await client.query<{ deactivated_at: Date | null }>('SELECT deactivated_at FROM accounts WHERE id = $1 FOR UPDATE', [input.accountId])).rows[0];
    if (!account) return { kind: 'not_found' };
    const existing = (await client.query<{ id: string; command_id: string; requested_by: AccountDeletionRequester; delete_after: Date; immediate: boolean }>(
      'SELECT id, command_id, requested_by, delete_after, immediate FROM account_deletion_requests WHERE account_id = $1', [input.accountId],
    )).rows[0];
    if (existing) {
      return existing.command_id === input.commandId && existing.requested_by === input.requestedBy && existing.immediate === input.immediate
        ? { kind: 'accepted', requestId: existing.id, deleteAfter: existing.immediate ? null : existing.delete_after, cancelCode: null }
        : { kind: 'already_requested' };
    }
    const requestId = randomUUID();
    const cancelCode = input.requestedBy === 'learner' && !input.immediate ? randomBytes(16).toString('base64url') : null;
    const deleteAfter = input.immediate ? input.now : new Date(input.now.getTime() + input.graceDays * DAY_MS);
    await client.query(
      `INSERT INTO account_deletion_requests
         (id, account_id, command_id, requested_by, requested_at, delete_after, immediate, previous_deactivated_at, cancel_code_hash)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [requestId, input.accountId, input.commandId, input.requestedBy, input.now, deleteAfter, input.immediate, account.deactivated_at,
        cancelCode ? sha256(cancelCode) : null],
    );
    await client.query('UPDATE accounts SET deactivated_at = COALESCE(deactivated_at, $2) WHERE id = $1', [input.accountId, input.now]);
    await client.query('UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL', [input.accountId, input.now]);
    await logDeletion(client, 'account_deletion_requested', requestId, input.accountId, input.now);
    return { kind: 'accepted', requestId, deleteAfter: input.immediate ? null : deleteAfter, cancelCode };
  });
}

/**
 * Cancels a pending request: only its requester, and only before `delete_after` (afterwards the completion owns it, whether or not the
 * worker has already run). The block is lifted as it was before the request (an account the administrator had deactivated stays so).
 * With `cancelCode` the request must carry that code (compared in constant time, `wrong_code` otherwise, also for a request without a code);
 * the cancellation removes the request, so a code serves once.
 */
export async function cancelAccountDeletion(pool: Pool, input: {
  readonly accountId: string; readonly by: AccountDeletionRequester; readonly now: Date; readonly cancelCode?: string;
}): Promise<CancelAccountDeletionOutcome> {
  return inTransaction(pool, async (client) => {
    const request = (await client.query<{
      id: string; requested_by: AccountDeletionRequester; delete_after: Date; previous_deactivated_at: Date | null; cancel_code_hash: string | null;
    }>(
      'SELECT id, requested_by, delete_after, previous_deactivated_at, cancel_code_hash FROM account_deletion_requests WHERE account_id = $1 FOR UPDATE',
      [input.accountId],
    )).rows[0];
    if (!request) return { kind: 'not_found' };
    if (input.cancelCode !== undefined && !sameCancelCode(input.cancelCode, request.cancel_code_hash)) return { kind: 'wrong_code' };
    if (request.requested_by !== input.by) return { kind: 'forbidden' };
    if (request.delete_after.getTime() <= input.now.getTime()) return { kind: 'due' };
    await client.query('SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE', [input.accountId]);
    await client.query('DELETE FROM account_deletion_requests WHERE id = $1', [request.id]);
    await client.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [input.accountId, request.previous_deactivated_at]);
    await logDeletion(client, 'account_deletion_cancelled', request.id, input.accountId, input.now);
    return { kind: 'cancelled', requestId: request.id };
  });
}

/**
 * Removes the account of a due request with everything it reaches, in one transaction (see the module comment for the locks). The foreign
 * keys cascade from the account (projects and all they hold, sessions, credentials, telemetry copies, exports...); the tables that name the
 * account or its projects without a foreign key are emptied here. Files: the export archives are erased by the export sweep once their rows
 * are gone; the temporary directories of the account's imports are named by the returned work ids, for the worker to remove after the
 * commit (a running import is also cancelled here and removes its own). Returns null when the request is no longer there or not yet due
 * (cancelled, or completed by another worker).
 */
export async function completeAccountDeletion(pool: Pool, input: { readonly requestId: string; readonly now: Date }): Promise<{ readonly importWorkIds: readonly string[] } | null> {
  return inTransaction(pool, async (client) => {
    const request = (await client.query<{ account_id: string }>(
      'SELECT account_id FROM account_deletion_requests WHERE id = $1 AND delete_after <= $2 FOR UPDATE', [input.requestId, input.now],
    )).rows[0];
    if (!request) return null;
    return removeAccount(client, { accountId: request.account_id, requestId: input.requestId, now: input.now, requestTelemetryDeletion: true });
  });
}

/**
 * F24, `mentat restore`: the account of a completed deletion is back with the data of an earlier dump; it is removed again, the same way.
 * The register already holds the completion, and the telemetry request of the original completion (with the copies it named, by
 * pseudonym) is merged with the register: no new request is made. Returns false when the account is not in this database.
 */
export async function redoAccountDeletion(pool: Pool, input: { readonly accountId: string; readonly requestId: string; readonly now: Date }): Promise<boolean> {
  return inTransaction(pool, async (client) => (await removeAccount(client, { ...input, requestTelemetryDeletion: false })) !== null);
}

async function removeAccount(client: PoolClient, input: {
  readonly accountId: string; readonly requestId: string; readonly now: Date; readonly requestTelemetryDeletion: boolean;
}): Promise<{ readonly importWorkIds: readonly string[] } | null> {
  const { accountId } = input;
  await lockAccountContents(client, accountId);
  const projectIds = (await client.query<{ id: string }>('SELECT id FROM projects WHERE account_id = $1 ORDER BY id FOR UPDATE', [accountId])).rows.map(({ id }) => id);
  const account = (await client.query<{ email: string; username: string | null; is_admin: boolean }>(
    'SELECT email, username, is_admin FROM accounts WHERE id = $1 FOR UPDATE', [accountId],
  )).rows[0];
  if (!account) return null;
  const importWorkIds = (await client.query<{ work_id: string }>('SELECT work_id FROM repository_imports WHERE account_id = $1', [accountId])).rows.map(({ work_id }) => work_id);
  await invalidateAccountRepositoryImports(client, accountId, input.now);
  // I16: the local telemetry copies go and the collector is asked, by pseudonym, to delete what it may hold; the request outlives the account.
  if (input.requestTelemetryDeletion) await requestAccountTelemetryDeletion(client, { accountId, now: input.now });
  // F22: no archive survives the deletion (the export lock comes last).
  await withdrawAccountDataExports(client, accountId, input.now);
  // Rows naming the account or its projects without a foreign key.
  await client.query('DELETE FROM object_lifecycle_events WHERE project_id = ANY($1::uuid[])', [projectIds]);
  await client.query('DELETE FROM quality_pseudonyms WHERE project_id = ANY($1::uuid[])', [projectIds]);
  await client.query('DELETE FROM quality_sensitive_projects WHERE project_id = ANY($1::uuid[])', [projectIds]);
  await client.query('DELETE FROM quality_telemetry_sources WHERE account_id = $1 OR project_id = ANY($2::uuid[])', [accountId, projectIds]);
  await client.query('DELETE FROM quality_report_accounts WHERE account_id = $1', [accountId]);
  // The keys of the login's limit (email, username), which the cancellation with the password shares, and of the password limit of a
  // deletion request (per account).
  const identifiers = [account.email, account.username].flatMap((value) => value ? [value.trim().toLowerCase()] : []);
  await client.query('DELETE FROM auth_rate_limits WHERE key_hash = ANY($1::text[])', [[
    ...identifiers.map(sha256), sha256(`f23-password:${accountId}`),
  ]]);
  // Queued jobs naming the account (reminders): pg-boss's own tables, present where the worker has started.
  if ((await client.query<{ present: boolean }>("SELECT to_regclass('pgboss.job') IS NOT NULL AS present")).rows[0]?.present) {
    await client.query("DELETE FROM pgboss.job WHERE data->>'accountId' = $1", [accountId]);
  }
  // The last administrator: the instance keeps its configuration and keys, and the bootstrap reopens only with a code issued from now on.
  if (account.is_admin) await client.query('UPDATE bootstrap_codes SET consumed_at = $1 WHERE consumed_at IS NULL', [input.now]);
  await client.query('DELETE FROM accounts WHERE id = $1', [accountId]);
  await logDeletion(client, 'account_deletion_completed', input.requestId, accountId, input.now);
  // Transient diagnostic copies in the API processes go with this commit, as for a targeted erasure.
  await client.query("SELECT pg_notify('mentat_diagnostics_invalidated', '')");
  return { importWorkIds };
}

/**
 * The worker's sweep: completes every due request, each in its own transaction. A failure is retried after a wait that doubles at each
 * failure in a row (2 s up to an hour), so a request that always fails never holds the others. Returns the work ids of the imports of the
 * deleted accounts, whose temporary directories the worker removes.
 */
export async function completeDueAccountDeletions(pool: Pool, now: Date): Promise<string[]> {
  const due = (await pool.query<{ id: string }>(
    `SELECT id FROM account_deletion_requests WHERE delete_after <= $1 AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
     ORDER BY next_attempt_at NULLS FIRST, delete_after, id LIMIT 20`, [now],
  )).rows;
  const importWorkIds: string[] = [];
  for (const { id } of due) {
    try {
      const completed = await completeAccountDeletion(pool, { requestId: id, now });
      if (completed) importWorkIds.push(...completed.importWorkIds);
    } catch (error) {
      await pool.query(
        `UPDATE account_deletion_requests SET failures = failures + 1,
           next_attempt_at = $2::timestamptz + make_interval(secs => least(3600, 2 * power(2, least(failures, 20))))
         WHERE id = $1`, [id, now],
      );
      console.error('Account deletion failed; it is retried later.', error instanceof Error ? error.message : 'unknown');
    }
  }
  return importWorkIds;
}

/** The minimal deletion register: random identifiers, kind and date only, oldest first. */
export async function readDeletionLog(pool: Pool): Promise<DeletionLogEntry[]> {
  const rows = (await pool.query<{ id: string; object_type: DeletionLogKind; object_id: string; occurred_at: Date }>(
    'SELECT id, object_type, object_id, occurred_at FROM deletion_events ORDER BY event_order',
  )).rows;
  return rows.map((row) => ({ entryId: row.id, kind: row.object_type, objectId: row.object_id, at: row.occurred_at.toISOString() }));
}

/** Removes the entries older than the horizon of the backups plus the grace period; the only way an entry leaves the register. */
export async function expireDeletionLog(pool: Pool, input: { readonly now: Date; readonly graceDays: number }): Promise<number> {
  return inTransaction(pool, async (client) => {
    await client.query("SET LOCAL mentat.deletion_log_expiry = 'on'");
    const cutoff = new Date(input.now.getTime() - (DELETION_LOG_BACKUP_HORIZON_DAYS + input.graceDays) * DAY_MS);
    return (await client.query('DELETE FROM deletion_events WHERE occurred_at < $1', [cutoff])).rowCount ?? 0;
  });
}

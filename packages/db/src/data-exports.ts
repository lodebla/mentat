import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { runLearnerCommand, type LearnerCommandResult } from './review-plan';

/**
 * F22: the learner's personal export, one at work per account. The web accepts the request; a worker builds the archive as a file
 * (named by the export id only) and reports progress and completion on the account's stream; the link lasts `linkDays` from completion,
 * then the export is expired and its file erased. Only the owner reads any of it: every read here is keyed by the account.
 */

export interface DataExportReceipt {
  readonly status: 'accepted';
  readonly commandId: string;
  readonly exportId: string;
  readonly workId: string;
  readonly cursor: string;
  readonly acceptedAt: string;
}

export type DataExportStatus = 'pending' | 'running' | 'completed' | 'expired' | 'failed';

export interface DataExportView {
  readonly exportId: string;
  readonly status: DataExportStatus;
  readonly progress: { readonly done: number; readonly total: number };
  readonly requestedAt: string;
  readonly completedAt: string | null;
  readonly expiresAt: string | null;
  readonly downloadUrl: string | null;
  readonly byteSize: number | null;
}

export interface AccountNotification {
  readonly kind: 'data_export_ready';
  readonly exportId: string;
  readonly createdAt: string;
  readonly expiresAt: string;
}

export interface AccountEvent {
  readonly seq: string;
  readonly type: string;
  readonly data: Record<string, unknown>;
}

/** Attempts of a worker on one export before it fails for good (a crash in the middle leaves it to the next one). */
const MAX_ATTEMPTS = 3;
/** The worker's lease on an export it builds (database time); it renews it while it waits for a slot and while it writes. */
export const DATA_EXPORT_LEASE_SECONDS = 120;

/** The lock that serialises, per account, a request, the replacement of the previous archive and the withdrawal by an erasure. */
async function lockAccountExports(client: PoolClient, accountId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mentat.data-export.${accountId}`]);
}

export function dataExportDownloadPath(exportId: string): string {
  return `/api/account/data-export/${exportId}/download`;
}

/** The file of an export inside the export directory: the id only, never a name, an account or a content. */
export function dataExportFileName(exportId: string, partial = false): string {
  return `${exportId}.zip${partial ? '.partial' : ''}`;
}

/**
 * «Esporta i miei dati»: once per commandId (a retry replays the receipt); refused while another export of the account is pending or
 * running. Serialised per account, so two concurrent requests end in one export and one refusal that names it. A new export replaces the
 * previous archive: the ready one is expired here and the worker's sweep erases its file, so an account holds at most one archive.
 */
export async function requestDataExport(
  pool: Pool,
  input: { readonly accountId: string; readonly commandId: string; readonly now: Date; readonly emailAvailable: boolean },
): Promise<LearnerCommandResult<DataExportReceipt, { readonly kind: 'export_already_active'; readonly exportId: string }>> {
  return runLearnerCommand<DataExportReceipt, { readonly kind: 'export_already_active'; readonly exportId: string }>(
    pool, { accountId: input.accountId, commandId: input.commandId, commandType: 'request_data_export', payload: {}, now: input.now }, async (client) => {
      await lockAccountExports(client, input.accountId);
      const active = (await client.query<{ id: string }>(
        "SELECT id FROM data_exports WHERE account_id = $1 AND status IN ('pending', 'running')", [input.accountId],
      )).rows[0];
      if (active) return { kind: 'export_already_active', exportId: active.id };
      const cursor = (await client.query<{ seq: string }>(
        'SELECT COALESCE(max(seq), 0)::text AS seq FROM account_events WHERE account_id = $1', [input.accountId],
      )).rows[0]!.seq;
      const replaced = (await client.query<{ id: string }>(
        `UPDATE data_exports SET status = 'expired', expired_at = $2, email_status = CASE WHEN email_status = 'pending' THEN 'none' ELSE email_status END
         WHERE account_id = $1 AND status = 'completed' RETURNING id`, [input.accountId, input.now],
      )).rows;
      for (const { id } of replaced) {
        await appendAccountEvent(client, { accountId: input.accountId, exportId: id, type: 'data_export_expired', data: { exportId: id }, now: input.now });
      }
      const exportId = randomUUID();
      const workId = randomUUID();
      await client.query(
        `INSERT INTO data_exports (id, account_id, command_id, work_id, status, cursor_seq, requested_at, email_status)
         VALUES ($1, $2, $3, $4, 'pending', $5, $6, $7)`,
        [exportId, input.accountId, input.commandId, workId, cursor, input.now, input.emailAvailable ? 'pending' : 'none'],
      );
      return { kind: 'completed', receipt: { status: 'accepted', commandId: input.commandId, exportId, workId, cursor, acceptedAt: input.now.toISOString() } };
    });
}

interface ExportRow {
  id: string;
  status: DataExportStatus;
  progress_done: number;
  progress_total: number;
  requested_at: Date;
  completed_at: Date | null;
  expires_at: Date | null;
  byte_size: string | null;
}

/** A completed export whose link has run out is expired from that instant, whether or not the sweep has erased its file yet. */
function viewOf(row: ExportRow, now: Date): DataExportView {
  const lapsed = row.status === 'completed' && row.expires_at !== null && row.expires_at <= now;
  const status = lapsed ? 'expired' : row.status;
  return {
    exportId: row.id,
    status,
    progress: { done: row.progress_done, total: row.progress_total },
    requestedAt: row.requested_at.toISOString(),
    completedAt: row.completed_at?.toISOString() ?? null,
    expiresAt: row.expires_at?.toISOString() ?? null,
    downloadUrl: status === 'completed' ? dataExportDownloadPath(row.id) : null,
    byteSize: status === 'completed' && row.byte_size !== null ? Number(row.byte_size) : null,
  };
}

/**
 * The account's latest export, or null when it never asked for one. Two requests can share `requested_at` (the product clock's instant):
 * the later one has the larger `cursor_seq`, because a request is accepted only after the previous export ended with an account event.
 */
export async function readDataExportView(pool: Pool, accountId: string, now: Date): Promise<DataExportView | null> {
  const row = (await pool.query<ExportRow>(
    `SELECT id, status, progress_done, progress_total, requested_at, completed_at, expires_at, byte_size::text
     FROM data_exports WHERE account_id = $1 ORDER BY requested_at DESC, cursor_seq DESC, id DESC LIMIT 1`, [accountId],
  )).rows[0];
  return row ? viewOf(row, now) : null;
}

/** In-app notifications: each export of the account that is ready and still downloadable. */
export async function listAccountNotifications(pool: Pool, accountId: string, now: Date): Promise<AccountNotification[]> {
  const rows = (await pool.query<{ id: string; completed_at: Date; expires_at: Date }>(
    `SELECT id, completed_at, expires_at FROM data_exports
     WHERE account_id = $1 AND status = 'completed' AND expires_at > $2 ORDER BY completed_at DESC LIMIT 20`, [accountId, now],
  )).rows;
  return rows.map((row) => ({ kind: 'data_export_ready', exportId: row.id, createdAt: row.completed_at.toISOString(), expiresAt: row.expires_at.toISOString() }));
}

export type DataExportDownload =
  | { readonly kind: 'available'; readonly fileName: string; readonly byteSize: number }
  | { readonly kind: 'expired' }
  | { readonly kind: 'not_found' };

/** The owner's archive. Another account, an administrator included, finds nothing: the same answer as an id that does not exist. */
export async function findDataExportDownload(pool: Pool, input: { readonly accountId: string; readonly exportId: string; readonly now: Date }): Promise<DataExportDownload> {
  const row = (await pool.query<{ status: DataExportStatus; expires_at: Date | null; byte_size: string | null }>(
    'SELECT status, expires_at, byte_size::text FROM data_exports WHERE id = $1 AND account_id = $2', [input.exportId, input.accountId],
  )).rows[0];
  if (!row) return { kind: 'not_found' };
  if (row.status === 'expired' || (row.status === 'completed' && row.expires_at !== null && row.expires_at <= input.now)) return { kind: 'expired' };
  if (row.status !== 'completed' || row.byte_size === null) return { kind: 'not_found' };
  return { kind: 'available', fileName: dataExportFileName(input.exportId), byteSize: Number(row.byte_size) };
}

/** Events of the account after `afterSeq`, in order, a page at a time. */
export async function listAccountEvents(pool: Pool, input: { readonly accountId: string; readonly afterSeq: string; readonly limit: number }): Promise<AccountEvent[]> {
  const rows = (await pool.query<{ seq: string; event_type: string; data: Record<string, unknown> }>(
    'SELECT seq::text, event_type, data FROM account_events WHERE account_id = $1 AND seq > $2::bigint ORDER BY seq LIMIT $3',
    [input.accountId, input.afterSeq, input.limit],
  )).rows;
  return rows.map((row) => ({ seq: row.seq, type: row.event_type, data: row.data }));
}

async function appendAccountEvent(client: Pool | PoolClient, input: { readonly accountId: string; readonly exportId: string; readonly type: string; readonly data: Record<string, unknown>; readonly now: Date }): Promise<void> {
  await client.query(
    'INSERT INTO account_events (account_id, export_id, event_type, data, recorded_at) VALUES ($1, $2, $3, $4::jsonb, $5)',
    [input.accountId, input.exportId, input.type, JSON.stringify(input.data), input.now],
  );
  await client.query("SELECT pg_notify('mentat_account_events', $1)", [input.accountId]);
}

export interface ClaimedDataExport {
  readonly exportId: string;
  readonly accountId: string;
  readonly attempt: number;
}

/**
 * Takes the oldest export waiting for a worker, or one whose worker stopped renewing its lease (a crash). An export that already used
 * its attempts fails instead of being taken again, so a file that always crashes the worker never holds the queue behind it. The exports
 * of a deactivated account wait (V12): nothing is built or sent for it until it is reactivated.
 */
export async function claimDataExport(pool: Pool, now: Date, leaseSeconds = DATA_EXPORT_LEASE_SECONDS): Promise<ClaimedDataExport | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query<{ id: string; account_id: string; attempt_count: number }>(
      `SELECT e.id, e.account_id, e.attempt_count FROM data_exports e JOIN accounts a ON a.id = e.account_id
       WHERE (e.status = 'pending' OR (e.status = 'running' AND e.lease_until < clock_timestamp())) AND a.deactivated_at IS NULL
       ORDER BY e.requested_at, e.id LIMIT 1 FOR UPDATE OF e SKIP LOCKED`,
    )).rows[0];
    if (!row) {
      await client.query('COMMIT');
      return null;
    }
    if (row.attempt_count >= MAX_ATTEMPTS) {
      await client.query(
        "UPDATE data_exports SET status = 'failed', failed_at = $2, failure_code = 'worker_interrupted', lease_until = NULL, email_status = CASE WHEN email_status = 'pending' THEN 'none' ELSE email_status END WHERE id = $1",
        [row.id, now],
      );
      await appendAccountEvent(client, { accountId: row.account_id, exportId: row.id, type: 'data_export_failed', data: { exportId: row.id }, now });
      await client.query('COMMIT');
      return claimDataExport(pool, now, leaseSeconds);
    }
    await client.query(
      `UPDATE data_exports SET status = 'running', started_at = COALESCE(started_at, $2), attempt_count = attempt_count + 1,
         progress_done = 0, lease_until = clock_timestamp() + make_interval(secs => $3) WHERE id = $1`,
      [row.id, now, leaseSeconds],
    );
    await client.query('COMMIT');
    return { exportId: row.id, accountId: row.account_id, attempt: row.attempt_count + 1 };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * One more step of the archive: renews the lease and reports it on the account's stream. False when the export is no longer this
 * worker's to build (an erasure withdrew it, or the lease lapsed and another worker took it): the caller stops and drops its file.
 */
export async function reportDataExportProgress(pool: Pool, input: { readonly exportId: string; readonly attempt: number; readonly done: number; readonly total: number; readonly now: Date; readonly leaseSeconds?: number }): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query<{ account_id: string }>(
      `UPDATE data_exports SET progress_done = $3, progress_total = $4, lease_until = clock_timestamp() + make_interval(secs => $5)
       WHERE id = $1 AND status = 'running' AND attempt_count = $2 RETURNING account_id`,
      [input.exportId, input.attempt, input.done, input.total, input.leaseSeconds ?? DATA_EXPORT_LEASE_SECONDS],
    )).rows[0];
    if (row) {
      await appendAccountEvent(client, { accountId: row.account_id, exportId: input.exportId, type: 'data_export_progress', data: { exportId: input.exportId, done: input.done, total: input.total }, now: input.now });
    }
    await client.query('COMMIT');
    return row !== undefined;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * The worker still builds this export (waiting for a slot, or inside a long category): the lease runs again from now, so no other worker
 * takes it. False when it is no longer this worker's to build.
 */
export async function renewDataExportLease(pool: Pool, input: { readonly exportId: string; readonly attempt: number; readonly leaseSeconds?: number }): Promise<boolean> {
  const renewed = await pool.query(
    `UPDATE data_exports SET lease_until = clock_timestamp() + make_interval(secs => $3)
     WHERE id = $1 AND status = 'running' AND attempt_count = $2`,
    [input.exportId, input.attempt, input.leaseSeconds ?? DATA_EXPORT_LEASE_SECONDS],
  );
  return renewed.rowCount === 1;
}

/**
 * The conditional update locks the attempt before it can publish its archive. A withdrawn or superseded attempt
 * owns only its partial file. A failed rename rolls back the completion and its notification.
 */
export async function completeDataExport(
  pool: Pool,
  input: { readonly exportId: string; readonly attempt: number; readonly byteSize: number; readonly linkDays: number; readonly now: Date },
  publish: () => Promise<void>,
): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const expiresAt = new Date(input.now.getTime() + input.linkDays * 86_400_000);
    const row = (await client.query<{ account_id: string }>(
      `UPDATE data_exports SET status = 'completed', completed_at = $3, expires_at = $4, byte_size = $5, lease_until = NULL, progress_done = progress_total
       WHERE id = $1 AND status = 'running' AND attempt_count = $2 RETURNING account_id`,
      [input.exportId, input.attempt, input.now, expiresAt, input.byteSize],
    )).rows[0];
    if (row) {
      await appendAccountEvent(client, { accountId: row.account_id, exportId: input.exportId, type: 'data_export_completed', data: { exportId: input.exportId, expiresAt: expiresAt.toISOString() }, now: input.now });
      await publish();
    }
    await client.query('COMMIT');
    return row !== undefined;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The build failed for good (a code, never a content); the learner may ask again. */
export async function failDataExport(pool: Pool, input: { readonly exportId: string; readonly attempt: number; readonly code: string; readonly now: Date }): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (await client.query<{ account_id: string }>(
      `UPDATE data_exports SET status = 'failed', failed_at = $3, failure_code = $4, lease_until = NULL,
         email_status = CASE WHEN email_status = 'pending' THEN 'none' ELSE email_status END
       WHERE id = $1 AND status = 'running' AND attempt_count = $2 RETURNING account_id`,
      [input.exportId, input.attempt, input.now, input.code],
    )).rows[0];
    if (row) await appendAccountEvent(client, { accountId: row.account_id, exportId: input.exportId, type: 'data_export_failed', data: { exportId: input.exportId }, now: input.now });
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Completed exports whose email is still to be sent: the address, the id and the deadline only. Taken one at a time, oldest first. A
 * deactivated account gets no email (V12); its email waits for the reactivation, while the link lasts.
 */
export async function claimDataExportEmail(pool: Pool): Promise<{ readonly exportId: string; readonly email: string; readonly expiresAt: Date } | null> {
  const row = (await pool.query<{ id: string; email: string; expires_at: Date }>(
    `UPDATE data_exports e SET email_status = 'sent'
     FROM accounts a
     WHERE e.id = (SELECT x.id FROM data_exports x JOIN accounts o ON o.id = x.account_id
                   WHERE x.email_status = 'pending' AND x.status = 'completed' AND o.deactivated_at IS NULL
                   ORDER BY x.completed_at LIMIT 1 FOR UPDATE OF x SKIP LOCKED)
       AND a.id = e.account_id
     RETURNING e.id, a.email, e.expires_at`,
  )).rows[0];
  return row ? { exportId: row.id, email: row.email, expiresAt: row.expires_at } : null;
}

export async function recordDataExportEmailFailure(pool: Pool, exportId: string): Promise<void> {
  await pool.query("UPDATE data_exports SET email_status = 'failed' WHERE id = $1", [exportId]);
}

/** Expires every export whose link has run out, in batches; returns how many. The worker's sweep then erases their files. */
export async function expireDataExports(pool: Pool, now: Date): Promise<number> {
  let total = 0;
  for (;;) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const rows = (await client.query<{ id: string; account_id: string }>(
        `UPDATE data_exports SET status = 'expired', expired_at = $1
         WHERE id IN (SELECT id FROM data_exports WHERE status = 'completed' AND expires_at <= $1 ORDER BY expires_at LIMIT 100 FOR UPDATE SKIP LOCKED)
         RETURNING id, account_id`, [now],
      )).rows;
      for (const row of rows) await appendAccountEvent(client, { accountId: row.account_id, exportId: row.id, type: 'data_export_expired', data: { exportId: row.id }, now });
      await client.query('COMMIT');
      total += rows.length;
      if (rows.length < 100) return total;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}

/** Of the given export ids, those whose files must stay: 'downloadable' (completed, not lapsed) or 'building' (pending or running). */
export async function liveDataExportFiles(pool: Pool, exportIds: readonly string[], now: Date): Promise<Map<string, 'building' | 'downloadable'>> {
  if (exportIds.length === 0) return new Map();
  const rows = (await pool.query<{ id: string; status: DataExportStatus }>(
    `SELECT id::text, status FROM data_exports WHERE id = ANY($1::uuid[])
       AND (status IN ('pending', 'running') OR (status = 'completed' AND expires_at > $2))`, [exportIds, now],
  )).rows;
  return new Map(rows.map(({ id, status }) => [id, status === 'completed' ? 'downloadable' : 'building']));
}

/**
 * Any erasure of the account's data (a session or project, the return plan, an attachment at the end of its restore window): an archive
 * made before it holds copies of what was erased, so it is no longer downloadable, and one still being built fails (its worker drops the
 * file: completing requires `running`). Runs in the erasure's transaction and holds the account's export lock until it commits: a request
 * made meanwhile waits, so its export is either withdrawn here or created after the erasure, and never built from a snapshot that still
 * holds the erased data.
 */
export async function withdrawAccountDataExports(client: PoolClient, accountId: string, now: Date): Promise<void> {
  await lockAccountExports(client, accountId);
  const rows = (await client.query<{ id: string; status: DataExportStatus }>(
    `UPDATE data_exports SET
       status = CASE WHEN status = 'completed' THEN 'expired' ELSE 'failed' END,
       expired_at = CASE WHEN status = 'completed' THEN $2::timestamptz ELSE expired_at END,
       failed_at = CASE WHEN status = 'completed' THEN failed_at ELSE $2::timestamptz END,
       failure_code = CASE WHEN status = 'completed' THEN failure_code ELSE 'withdrawn_by_erasure' END,
       lease_until = NULL,
       email_status = CASE WHEN email_status = 'pending' THEN 'none' ELSE email_status END
     WHERE account_id = $1 AND status IN ('pending', 'running', 'completed')
     RETURNING id, status`, [accountId, now],
  )).rows;
  for (const row of rows) {
    await appendAccountEvent(client, { accountId, exportId: row.id, type: row.status === 'expired' ? 'data_export_expired' : 'data_export_failed', data: { exportId: row.id }, now });
  }
}

/**
 * F24, `mentat restore`: a completed export of the restored data whose archive is no longer in the export directory (withdrawn, lapsed or
 * removed with its account after the dump) is not offered again: it expires, with its account event. Returns how many.
 */
export async function expireDataExportsWithoutArchive(pool: Pool, input: { readonly archiveExists: (fileName: string) => boolean; readonly now: Date }): Promise<number> {
  const completed = (await pool.query<{ id: string }>("SELECT id FROM data_exports WHERE status = 'completed'")).rows;
  const missing = completed.map(({ id }) => id).filter((id) => !input.archiveExists(dataExportFileName(id)));
  if (missing.length === 0) return 0;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const rows = (await client.query<{ id: string; account_id: string }>(
      `UPDATE data_exports SET status = 'expired', expired_at = $2, lease_until = NULL,
         email_status = CASE WHEN email_status = 'pending' THEN 'none' ELSE email_status END
       WHERE id = ANY($1::uuid[]) AND status = 'completed' RETURNING id, account_id`, [missing, input.now],
    )).rows;
    for (const row of rows) await appendAccountEvent(client, { accountId: row.account_id, exportId: row.id, type: 'data_export_expired', data: { exportId: row.id }, now: input.now });
    await client.query('COMMIT');
    return rows.length;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

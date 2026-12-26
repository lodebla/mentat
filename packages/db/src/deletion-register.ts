import type { Pool, PoolClient } from 'pg';
import type { DeletionLogEntry } from '@mentat/contract';
import { accountDigest, completeAccountDeletion, expireDeletionLog, redoAccountDeletion } from './account-deletion';
import { eraseExpiredAttachments, eraseRegisteredAttachment } from './attachment-erasure';
import { expireDataExports, expireDataExportsWithoutArchive, withdrawAccountDataExports } from './data-exports';
import { eraseTargetedObject } from './targeted-erasure';
import { applyTechnicalRetention } from './technical-retention';

/**
 * F24: the minimal deletion register as it travels with a dump, and its application by `mentat restore` (§16.10).
 *
 * The register is the append-only `deletion_events` (random identifiers, kind, date; the sha256 of the account id on the entries of an
 * account deletion; the random id of each personal credential removed), plus what is needed to apply it again on older data without
 * naming more than the database already does: the pending account deletion requests (the block of the account and its due date), the
 * telemetry deletion requests with the copies they name, by pseudonymous identifiers (I16), and the telemetry decisions (level, on or
 * off, instant; the account only as the sha256 of its id, never the author). A restore merges the register of the dump, of the active
 * database and of the most recent backup, then, in the restored database and before anything opens it, removes the deleted accounts
 * again, re-blocks the pending requests, erases the erased projects, sessions and attachments, removes the personal credentials removed
 * since, brings back the telemetry decisions taken since (a revocation withdraws the unsent copies again), withdraws the telemetry copies
 * whose deletion was requested, revokes every session and applies the expiries.
 */
export interface RegisterEntry {
  readonly id: string;
  readonly kind: DeletionLogEntry['kind'];
  readonly objectId: string;
  readonly at: string;
  readonly accountDigest: string | null;
}

export interface RegisterAccountDeletionRequest {
  readonly id: string;
  readonly accountId: string;
  readonly commandId: string;
  readonly requestedBy: 'learner' | 'administrator';
  readonly requestedAt: string;
  readonly deleteAfter: string;
  readonly immediate: boolean;
  readonly previousDeactivatedAt: string | null;
  readonly cancelCodeHash: string | null;
}

export interface RegisterTelemetryRequest {
  readonly id: string;
  readonly accountId: string | null;
  readonly commandId: string | null;
  readonly origin: 'learner' | 'targeted_erasure' | 'account_deletion';
  readonly requestedAt: string;
  readonly subject: string | null;
  readonly local: 'pending' | 'removed';
  readonly remote: 'pending' | 'delivered_unconfirmed' | 'undeliverable' | 'not_needed';
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly items: readonly { readonly objectId: string; readonly destination: string | null; readonly expiresAt: string; readonly deliveredAt: string | null }[];
}

export interface RegisterTelemetryDecision {
  readonly id: string;
  readonly scope: 'instance' | 'account';
  readonly accountDigest: string | null;
  readonly level: 'diagnostics' | 'quality' | 'content';
  readonly enabled: boolean;
  readonly destination: string | null;
  readonly informationVersion: string;
  readonly decidedAt: string;
}

export interface DeletionRegister {
  readonly entries: readonly RegisterEntry[];
  readonly accountDeletionRequests: readonly RegisterAccountDeletionRequest[];
  readonly telemetryRequests: readonly RegisterTelemetryRequest[];
  readonly telemetryDecisions: readonly RegisterTelemetryDecision[];
}

export interface RegisterApplication {
  readonly entries: number;
  readonly accountsDeleted: number;
  readonly accountsBlocked: number;
  readonly deletionsCancelled: number;
  readonly projectsErased: number;
  readonly sessionsErased: number;
  readonly attachmentsErased: number;
  readonly telemetryRequestsMerged: number;
  readonly telemetryCopiesWithdrawn: number;
  readonly exportsExpired: number;
  readonly telemetryDecisionsRestored: number;
  readonly credentialsRemoved: number;
  readonly sessionsRevoked: number;
}

const iso = (value: Date | null): string | null => value ? value.toISOString() : null;

/**
 * The register of a database, at the current schema or an earlier one: what an older schema does not have yet (the account digest,
 * the account deletion requests, the telemetry deletion requests) is simply absent from its register.
 */
export async function readDeletionRegister(pool: Pool | PoolClient): Promise<DeletionRegister> {
  const present = async (table: string) => (await pool.query<{ present: boolean }>('SELECT to_regclass($1) IS NOT NULL AS present', [`public.${table}`])).rows[0]?.present ?? false;
  const digest = ((await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'deletion_events' AND column_name = 'account_digest'")).rowCount ?? 0) > 0;
  const entries = (await pool.query<{ id: string; object_type: RegisterEntry['kind']; object_id: string; occurred_at: Date; account_digest: string | null }>(
    `SELECT id, object_type, object_id, occurred_at, ${digest ? 'account_digest' : 'NULL::text AS account_digest'} FROM deletion_events ORDER BY event_order`)).rows
    .map((row) => ({ id: row.id, kind: row.object_type, objectId: row.object_id, at: row.occurred_at.toISOString(), accountDigest: row.account_digest }));
  const telemetryDecisions = (await pool.query<{
    id: string; scope: 'instance' | 'account'; account_id: string | null; level: RegisterTelemetryDecision['level']; enabled: boolean;
    destination: string | null; information_version: string; decided_at: Date;
  }>(`SELECT id, scope, account_id, level, enabled, destination, information_version, decided_at
      FROM telemetry_decisions ORDER BY decided_at, decision_order`)).rows
    .map((row) => ({
      id: row.id, scope: row.scope, accountDigest: row.account_id ? accountDigest(row.account_id) : null, level: row.level, enabled: row.enabled,
      destination: row.destination, informationVersion: row.information_version, decidedAt: row.decided_at.toISOString(),
    }));
  const accountDeletionRequests: RegisterAccountDeletionRequest[] = !await present('account_deletion_requests') ? [] : (await pool.query<{
    id: string; account_id: string; command_id: string; requested_by: 'learner' | 'administrator'; requested_at: Date; delete_after: Date;
    immediate: boolean; previous_deactivated_at: Date | null; cancel_code_hash: string | null;
  }>(`SELECT id, account_id, command_id, requested_by, requested_at, delete_after, immediate, previous_deactivated_at, cancel_code_hash
      FROM account_deletion_requests ORDER BY requested_at, id`)).rows
    .map((row) => ({
      id: row.id, accountId: row.account_id, commandId: row.command_id, requestedBy: row.requested_by, requestedAt: row.requested_at.toISOString(),
      deleteAfter: row.delete_after.toISOString(), immediate: row.immediate, previousDeactivatedAt: iso(row.previous_deactivated_at),
      cancelCodeHash: row.cancel_code_hash,
    }));
  if (!await present('telemetry_deletion_requests')) return { entries, accountDeletionRequests, telemetryRequests: [], telemetryDecisions };
  const items = (await pool.query<{ request_id: string; object_id: string; destination: string | null; expires_at: Date; delivered_at: Date | null }>(
    'SELECT request_id, object_id, destination, expires_at, delivered_at FROM telemetry_deletion_items ORDER BY request_id, object_id')).rows;
  const telemetryRequests = (await pool.query<{
    id: string; account_id: string | null; command_id: string | null; origin: RegisterTelemetryRequest['origin']; requested_at: Date; subject: string | null;
    local: RegisterTelemetryRequest['local']; remote: RegisterTelemetryRequest['remote']; attempts: number; next_attempt_at: Date | null;
  }>(`SELECT id, account_id, command_id, origin, requested_at, subject, local, remote, attempts, next_attempt_at
      FROM telemetry_deletion_requests ORDER BY requested_at, id`)).rows
    .map((row) => ({
      id: row.id, accountId: row.account_id, commandId: row.command_id, origin: row.origin, requestedAt: row.requested_at.toISOString(),
      subject: row.subject, local: row.local, remote: row.remote, attempts: row.attempts, nextAttemptAt: iso(row.next_attempt_at),
      items: items.filter((item) => item.request_id === row.id).map((item) => ({
        objectId: item.object_id, destination: item.destination, expiresAt: item.expires_at.toISOString(), deliveredAt: iso(item.delivered_at),
      })),
    }));
  return { entries, accountDeletionRequests, telemetryRequests, telemetryDecisions };
}

/** How far a telemetry request went: a merged request keeps the furthest state any register knew. */
const remoteRank = { pending: 0, not_needed: 1, undeliverable: 1, delivered_unconfirmed: 2 } as const;

function mergeRegisters(sources: readonly DeletionRegister[]): DeletionRegister {
  const entries = new Map<string, RegisterEntry>();
  const objects = new Set<string>();
  for (const entry of sources.flatMap((source) => source.entries).sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))) {
    const key = `${entry.kind}:${entry.objectId}`;
    if (entries.has(entry.id) || objects.has(key)) continue;
    entries.set(entry.id, entry);
    objects.add(key);
  }
  const requests = new Map<string, RegisterAccountDeletionRequest>();
  for (const request of sources.flatMap((source) => source.accountDeletionRequests)) if (!requests.has(request.id)) requests.set(request.id, request);
  const telemetry = new Map<string, RegisterTelemetryRequest>();
  for (const request of sources.flatMap((source) => source.telemetryRequests)) {
    const known = telemetry.get(request.id);
    if (!known) { telemetry.set(request.id, request); continue; }
    const furthest = (request.local === 'removed' && known.local === 'pending') || remoteRank[request.remote] > remoteRank[known.remote] ? request : known;
    const itemsById = new Map([...known.items, ...request.items].map((item) => [item.objectId, item]));
    for (const item of [...known.items, ...request.items]) if (item.deliveredAt) itemsById.set(item.objectId, item);
    telemetry.set(request.id, { ...furthest, accountId: known.accountId ?? request.accountId, subject: known.subject ?? request.subject, items: [...itemsById.values()] });
  }
  const decisions = new Map<string, RegisterTelemetryDecision>();
  for (const decision of sources.flatMap((source) => source.telemetryDecisions)) if (!decisions.has(decision.id)) decisions.set(decision.id, decision);
  return {
    entries: [...entries.values()], accountDeletionRequests: [...requests.values()], telemetryRequests: [...telemetry.values()],
    telemetryDecisions: [...decisions.values()].sort((a, b) => a.decidedAt.localeCompare(b.decidedAt) || a.id.localeCompare(b.id)),
  };
}

/**
 * Telemetry decisions taken after the dump: back in their order, the account found by the digest of its id, without an author. A
 * revocation of the Contenuti level withdraws again the unsent copies it withdrew, as markers without content (I16), so the worker never
 * sends them; the other levels are checked against the decisions when they are sent.
 */
async function applyTelemetryDecisions(pool: Pool, decisions: readonly RegisterTelemetryDecision[]): Promise<{ restored: number; withdrawn: number }> {
  const known = new Set((await pool.query<{ id: string }>('SELECT id FROM telemetry_decisions')).rows.map(({ id }) => id));
  const accountsByDigest = new Map((await pool.query<{ id: string }>('SELECT id FROM accounts')).rows.map(({ id }) => [accountDigest(id), id]));
  let restored = 0;
  let withdrawn = 0;
  for (const decision of decisions) {
    if (known.has(decision.id)) continue;
    const accountId = decision.scope === 'account' ? (decision.accountDigest ? accountsByDigest.get(decision.accountDigest) : undefined) : null;
    if (accountId === undefined) continue;
    await pool.query(
      `INSERT INTO telemetry_decisions (id, scope, account_id, author_account_id, level, enabled, destination, information_version, decided_at)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, $8)`,
      [decision.id, decision.scope, accountId, decision.level, decision.enabled, decision.destination, decision.informationVersion, decision.decidedAt]);
    restored += 1;
    if (decision.enabled || decision.level !== 'content') continue;
    withdrawn += (await pool.query(
      `UPDATE content_telemetry_copies SET record = NULL, category = NULL, withdrawn_at = $2, withdrawn_reason = 'revoked'
       WHERE sent_at IS NULL AND record IS NOT NULL AND ($1::uuid IS NULL OR account_id = $1::uuid)`, [accountId, decision.decidedAt])).rowCount ?? 0;
  }
  return { restored, withdrawn };
}

async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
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

/** Telemetry: the requests of the register in the restored data, at their furthest state, and the copies they name withdrawn again. */
async function applyTelemetryRequests(pool: Pool, requests: readonly RegisterTelemetryRequest[], now: Date): Promise<{ merged: number; withdrawn: number }> {
  let merged = 0;
  let withdrawn = 0;
  for (const request of requests) {
    await transaction(pool, async (client) => {
      const accountId = request.accountId && (await client.query('SELECT 1 FROM accounts WHERE id = $1', [request.accountId])).rowCount ? request.accountId : null;
      if (accountId) await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`mentat.contents.${accountId}`]);
      const current = (await client.query<{ local: RegisterTelemetryRequest['local']; remote: RegisterTelemetryRequest['remote'] }>(
        'SELECT local, remote FROM telemetry_deletion_requests WHERE id = $1 FOR UPDATE', [request.id])).rows[0];
      const changed = !current || (request.local === 'removed' && current.local === 'pending') || remoteRank[request.remote] > remoteRank[current.remote];
      if (!current) {
        await client.query(
          `INSERT INTO telemetry_deletion_requests (id, account_id, command_id, origin, requested_at, subject, local, remote, attempts, next_attempt_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [request.id, accountId, request.commandId, request.origin, request.requestedAt, request.subject, request.local, request.remote,
            request.attempts, request.nextAttemptAt]);
      } else if (changed) {
        await client.query(
          'UPDATE telemetry_deletion_requests SET local = $2, remote = $3, subject = COALESCE(subject, $4), attempts = $5, next_attempt_at = $6 WHERE id = $1',
          [request.id, request.local, request.remote, request.subject, request.attempts, request.nextAttemptAt]);
      }
      if (changed) merged += 1;
      for (const item of request.items) {
        await client.query(
          `INSERT INTO telemetry_deletion_items (request_id, object_id, destination, expires_at, delivered_at) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (request_id, object_id) DO UPDATE SET delivered_at = COALESCE(telemetry_deletion_items.delivered_at, EXCLUDED.delivered_at)`,
          [request.id, item.objectId, item.destination, item.expiresAt, item.deliveredAt]);
      }
      // The copies named, and for a request of the learner or of the deletion of the account every copy of the account taken before it,
      // are again markers without text: never sent, never listed as waiting.
      const named = await client.query(
        `UPDATE content_telemetry_copies SET record = NULL, category = NULL, withdrawn_at = COALESCE(withdrawn_at, $3::timestamptz), withdrawn_reason = 'deletion_requested'
         WHERE erased_at IS NULL AND withdrawn_reason IS DISTINCT FROM 'deletion_requested'
           AND (id = ANY($1::uuid[]) OR (account_id = $2 AND collected_at <= $3::timestamptz AND $4))`,
        [request.items.map((item) => item.objectId), accountId, request.requestedAt, request.local === 'removed' && request.origin !== 'targeted_erasure']);
      withdrawn += named.rowCount ?? 0;
      if (accountId && request.local === 'removed' && request.origin !== 'targeted_erasure') {
        await client.query(`UPDATE quality_telemetry_sources SET state = 'expired' WHERE account_id = $1 AND state IN ('pending', 'reserved') AND first_seen_at <= $2`,
          [accountId, request.requestedAt]);
      }
      if (accountId && changed) {
        await client.query(
          `INSERT INTO telemetry_deletion_events (request_id, account_id, local, remote, occurred_at)
           SELECT id, account_id, local, remote, $2 FROM telemetry_deletion_requests WHERE id = $1`, [request.id, now]);
      }
    });
  }
  return { merged, withdrawn };
}

/** Accounts: deleted again, cancellations honoured, pending requests (and the block they impose) back. */
async function applyAccountDeletions(pool: Pool, register: DeletionRegister, now: Date): Promise<{ deleted: number; blocked: number; cancelled: number }> {
  const byKind = (kind: RegisterEntry['kind']) => register.entries.filter((entry) => entry.kind === kind);
  const completed = new Set(byKind('account_deletion_completed').map((entry) => entry.objectId));
  const cancelled = new Set(byKind('account_deletion_cancelled').map((entry) => entry.objectId));
  const accounts = (await pool.query<{ id: string }>('SELECT id FROM accounts')).rows.map(({ id }) => id);
  const accountsByDigest = new Map(accounts.map((id) => [accountDigest(id), id]));
  const restoredRequests = new Map((await pool.query<{ id: string; account_id: string }>('SELECT id, account_id FROM account_deletion_requests')).rows
    .map((row) => [row.id, row.account_id]));
  let deleted = 0;
  let blocked = 0;
  let cancelledCount = 0;
  // A completed deletion: the account is found by the digest of its id, or by the request the restored data still hold.
  for (const entry of byKind('account_deletion_completed')) {
    const accountId = (entry.accountDigest ? accountsByDigest.get(entry.accountDigest) : undefined) ?? restoredRequests.get(entry.objectId);
    if (accountId && await redoAccountDeletion(pool, { accountId, requestId: entry.objectId, now })) deleted += 1;
  }
  // A cancelled request the restored data still hold: lifted as the cancellation did.
  for (const requestId of cancelled) {
    if (completed.has(requestId) || !restoredRequests.has(requestId)) continue;
    await transaction(pool, async (client) => {
      const request = (await client.query<{ account_id: string; previous_deactivated_at: Date | null }>(
        'DELETE FROM account_deletion_requests WHERE id = $1 RETURNING account_id, previous_deactivated_at', [requestId])).rows[0];
      if (request) await client.query('UPDATE accounts SET deactivated_at = $2 WHERE id = $1', [request.account_id, request.previous_deactivated_at]);
    });
    cancelledCount += 1;
  }
  // A request made after the dump and still pending: back, with the block; due at once when its date passed.
  for (const request of register.accountDeletionRequests) {
    if (completed.has(request.id) || cancelled.has(request.id) || restoredRequests.has(request.id)) continue;
    const inserted = await transaction(pool, async (client) => {
      const account = (await client.query<{ deactivated_at: Date | null }>('SELECT deactivated_at FROM accounts WHERE id = $1 FOR UPDATE', [request.accountId])).rows[0];
      if (!account || (await client.query('SELECT 1 FROM account_deletion_requests WHERE account_id = $1', [request.accountId])).rowCount) return false;
      await client.query(
        `INSERT INTO account_deletion_requests
           (id, account_id, command_id, requested_by, requested_at, delete_after, immediate, previous_deactivated_at, cancel_code_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [request.id, request.accountId, request.commandId, request.requestedBy, request.requestedAt, request.deleteAfter, request.immediate,
          request.previousDeactivatedAt ?? account.deactivated_at, request.cancelCodeHash]);
      await client.query('UPDATE accounts SET deactivated_at = COALESCE(deactivated_at, $2) WHERE id = $1', [request.accountId, request.requestedAt]);
      await client.query('UPDATE sessions SET revoked_at = $2 WHERE account_id = $1 AND revoked_at IS NULL', [request.accountId, now]);
      return true;
    });
    if (!inserted) continue;
    blocked += 1;
    if (Date.parse(request.deleteAfter) <= now.getTime() && await completeAccountDeletion(pool, { requestId: request.id, now })) deleted += 1;
  }
  return { deleted, blocked, cancelled: cancelledCount };
}

/**
 * Applies the merged register to a restored database that nothing else uses yet, then the expiries. The register rows go in first, with
 * their own identifiers and dates, so the register stays whole; while the erasures are applied again the guard that rejects facts naming
 * an erased object is off (the erasures rewrite or append facts that name it, as they did before their own register row existed).
 */
export async function applyDeletionRegister(pool: Pool, sources: readonly DeletionRegister[], input: {
  readonly now: Date; readonly restoreWindowDays: number; readonly graceDays: number; readonly archiveExists: (fileName: string) => boolean;
}): Promise<RegisterApplication> {
  const register = mergeRegisters(sources);
  const { now } = input;
  for (const entry of register.entries) {
    await pool.query(
      `INSERT INTO deletion_events (id, object_type, object_id, occurred_at, account_digest) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [entry.id, entry.kind, entry.objectId, entry.at, entry.accountDigest]);
  }
  await pool.query('ALTER TABLE project_events DISABLE TRIGGER project_events_erased_object_guard');
  try {
    const telemetry = await applyTelemetryRequests(pool, register.telemetryRequests, now);
    const accounts = await applyAccountDeletions(pool, register, now);
    const decisions = await applyTelemetryDecisions(pool, register.telemetryDecisions);
    // Personal credentials removed since the dump stay removed; every session ends, so one revoked since the dump is not valid again.
    const credentialIds = register.entries.filter(({ kind }) => kind === 'personal_credential').map(({ objectId }) => objectId);
    const credentialsRemoved = credentialIds.length === 0 ? 0
      : (await pool.query("DELETE FROM secret_credentials WHERE owner_kind = 'account' AND id = ANY($1::uuid[])", [credentialIds])).rowCount ?? 0;
    const sessionsRevoked = (await pool.query('UPDATE sessions SET revoked_at = $1 WHERE revoked_at IS NULL', [now])).rowCount ?? 0;
    const notebookIds = register.entries.filter(({ kind }) => kind === 'notebook_item').map(({ objectId }) => objectId);
    if (notebookIds.length) await transaction(pool, async (client) => {
      // Sources and annotations both use fresh server-generated UUIDs. Erasing a source cascades to its own annotations.
      const sources = await client.query<{ account_id: string }>(
        `DELETE FROM notebook_sources s USING projects p WHERE s.project_id = p.id AND s.id = ANY($1::uuid[]) RETURNING p.account_id`, [notebookIds]);
      const marks = await client.query<{ account_id: string }>(
        `DELETE FROM notebook_marks m USING notebook_sources s, projects p
         WHERE m.source_id = s.id AND s.project_id = p.id AND m.id = ANY($1::uuid[]) RETURNING p.account_id`, [notebookIds]);
      const accounts = new Set(sources.rows.map((r) => r.account_id));
      for (const mark of marks.rows) accounts.add(mark.account_id);
      for (const id of accounts) await withdrawAccountDataExports(client, id, now);
    });
    let projectsErased = 0;
    let sessionsErased = 0;
    let attachmentsErased = 0;
    for (const entry of register.entries) {
      if (entry.kind === 'project' || entry.kind === 'session') {
        const outcome = await eraseTargetedObject(pool, { objectType: entry.kind, objectId: entry.objectId, now });
        if (outcome !== 'not_found' && entry.kind === 'project') projectsErased += 1;
        if (outcome !== 'not_found' && entry.kind === 'session') sessionsErased += 1;
      } else if (entry.kind === 'attachment' && await eraseRegisteredAttachment(pool, { attachmentId: entry.objectId, now })) {
        attachmentsErased += 1;
      }
    }
    // The expiries the restored data missed: attachments past their window, export links, archives gone, technical content, the register.
    attachmentsErased += (await eraseExpiredAttachments(pool, { now, restoreWindowDays: input.restoreWindowDays })).erased.length;
    const exportsExpired = await expireDataExports(pool, now) + await expireDataExportsWithoutArchive(pool, { archiveExists: input.archiveExists, now });
    await applyTechnicalRetention(pool, now);
    await expireDeletionLog(pool, { now, graceDays: input.graceDays });
    return {
      entries: register.entries.length, accountsDeleted: accounts.deleted, accountsBlocked: accounts.blocked, deletionsCancelled: accounts.cancelled,
      projectsErased, sessionsErased, attachmentsErased, telemetryRequestsMerged: telemetry.merged,
      telemetryCopiesWithdrawn: telemetry.withdrawn + decisions.withdrawn, exportsExpired, telemetryDecisionsRestored: decisions.restored,
      credentialsRemoved, sessionsRevoked,
    };
  } finally {
    await pool.query('ALTER TABLE project_events ENABLE TRIGGER project_events_erased_object_guard');
  }
}

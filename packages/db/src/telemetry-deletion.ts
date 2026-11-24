import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { contentSubjects, lockContents, type TelemetryHeldObject } from './content-telemetry';

/** Fondamenta's deletion register learns the request, once (a new identifier: nothing to replay). */
async function registerRequest(client: PoolClient, requestId: string, now: Date): Promise<void> {
  await client.query(`INSERT INTO deletion_events (id, object_type, object_id, occurred_at) VALUES ($1, 'telemetry_request', $2, $3)`, [randomUUID(), requestId, now]);
}

/**
 * «Dati inviati» and the deletion of the telemetry copies (§16.9, §16.10; I16).
 *
 * A deletion request removes the local telemetry copies of an account, never the originals of the product, and asks the collector that
 * holds the copies and reports sent (or handed over with an unknown outcome) to remove them, naming them only by their pseudonymous
 * identifiers and the pseudonym of the account. It comes from the learner («Dati inviati», once per commandId), from a targeted erasure
 * (the copies of the erased sources) or from the deletion of the account (everything, `requestAccountTelemetryDeletion`). Every request is
 * written in Fondamenta's deletion register (`deletion_events`, `telemetry_request`).
 *
 * Without a real collection service, protocol and credentials a remote deletion cannot be verified: a 2xx answer of the collector makes the
 * request `delivered_unconfirmed`, never confirmed. A request that cannot be delivered before every copy it names expired at the collector
 * becomes `undeliverable`.
 *
 * Locks, in the order of the Content and Quality works: the account lock of the targeted erasure (`mentat.contents.<id>`), then rows.
 */
export type TelemetryDeletionOrigin = 'learner' | 'targeted_erasure' | 'account_deletion';
export type TelemetryDeletionLocal = 'pending' | 'removed';
export type TelemetryDeletionRemote = 'pending' | 'delivered_unconfirmed' | 'undeliverable' | 'not_needed';

/** What «Dati inviati» shows at most per list, newest first; the totals say how many there are. */
const VIEW_LIMIT = 1_000;
/** Requests handled per run of the worker, each in its own transaction. */
const REQUESTS_PER_RUN = 16;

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

/** The change of a request, in order, for the snapshot cursor and the event stream; none once the account no longer exists. */
async function recordChange(client: PoolClient, requestId: string, now: Date): Promise<string | null> {
  const inserted = await client.query<{ event_order: string }>(
    `INSERT INTO telemetry_deletion_events (request_id, account_id, local, remote, occurred_at)
     SELECT id, account_id, local, remote, $2 FROM telemetry_deletion_requests WHERE id = $1 AND account_id IS NOT NULL
     RETURNING event_order`,
    [requestId, now]);
  return inserted.rows[0]?.event_order ?? null;
}

/** Names the objects in the request, except those a request of the same account already named. Returns how many it names. */
async function nameObjects(client: PoolClient, requestId: string, accountId: string, objects: readonly TelemetryHeldObject[]): Promise<number> {
  if (objects.length === 0) return 0;
  const named = await client.query(
    `INSERT INTO telemetry_deletion_items (request_id, level, object_id, destination, expires_at)
     SELECT $1, o.level, o.id, o.destination, o.expires_at
     FROM unnest($2::text[], $3::uuid[], $4::text[], $5::timestamptz[]) AS o(level, id, destination, expires_at)
     WHERE NOT EXISTS (SELECT 1 FROM telemetry_deletion_items i JOIN telemetry_deletion_requests q ON q.id = i.request_id
                       WHERE i.object_id = o.id AND i.level = o.level AND q.account_id = $6 AND q.id <> $1)
     ON CONFLICT DO NOTHING`,
    [requestId, objects.map((o) => o.level), objects.map((o) => o.id), objects.map((o) => o.destination), objects.map((o) => o.expiresAt), accountId]);
  return named.rowCount ?? 0;
}

/**
 * Removes the local telemetry copies of the account, under its account lock held by the caller, and returns what the collector may hold. A
 * Content copy keeps only a marker (identifier, expiry), so that its source, which stays, is never prepared again; a copy erased before was
 * already named by its erasure. A Quality report the account contributed to loses its records (it is of the instance: the other learners
 * still see it as sent); the facts of the account still waiting, or reserved by a report in flight, never leave.
 */
async function removeAccountCopies(client: PoolClient, accountId: string, now: Date): Promise<TelemetryHeldObject[]> {
  const copies = await client.query<{ id: string; handed: boolean; destination: string | null; expires_at: Date }>(
    `UPDATE content_telemetry_copies SET record = NULL, category = NULL, withdrawn_at = $2, withdrawn_reason = 'deletion_requested'
     WHERE account_id = $1 AND expires_at > $2 AND erased_at IS NULL AND withdrawn_reason IS DISTINCT FROM 'deletion_requested'
       AND (record IS NOT NULL OR withdrawn_at IS NOT NULL OR attempted_at IS NOT NULL)
     RETURNING id, attempted_at IS NOT NULL AS handed, destination, expires_at`,
    [accountId, now]);
  const reports = await client.query<{ id: string; destination: string | null; expires_at: Date }>(
    `UPDATE quality_reports r SET records = NULL, erased_at = COALESCE(r.erased_at, $2)
     FROM quality_report_accounts a WHERE a.report_id = r.id AND a.account_id = $1 AND r.expires_at > $2
     RETURNING r.id, r.destination, r.expires_at`,
    [accountId, now]);
  await client.query(`UPDATE quality_telemetry_sources SET state = 'expired' WHERE account_id = $1 AND state IN ('pending', 'reserved')`, [accountId]);
  return [
    ...copies.rows.filter((row) => row.handed).map((row) => ({ level: 'content' as const, id: row.id, accountId, destination: row.destination, expiresAt: row.expires_at })),
    ...reports.rows.map((row) => ({ level: 'quality' as const, id: row.id, accountId, destination: row.destination, expiresAt: row.expires_at })),
  ];
}

/** A request whose local removal is done: it names the objects, written once in the deletion register. */
async function recordRemovedRequest(client: PoolClient, input: { readonly accountId: string; readonly origin: TelemetryDeletionOrigin; readonly objects: readonly TelemetryHeldObject[]; readonly now: Date }): Promise<string> {
  const requestId = randomUUID();
  await client.query(
    `INSERT INTO telemetry_deletion_requests (id, account_id, origin, requested_at, local, remote) VALUES ($1, $2, $3, $4, 'removed', 'pending')`,
    [requestId, input.accountId, input.origin, input.now]);
  await registerRequest(client, requestId, input.now);
  await settleRemoval(client, requestId, input.accountId, input.objects);
  await recordChange(client, requestId, input.now);
  return requestId;
}

/** After the local removal: the objects named, the pseudonym of the account when something is to be asked to the collector. */
async function settleRemoval(client: PoolClient, requestId: string, accountId: string, objects: readonly TelemetryHeldObject[]): Promise<void> {
  const named = await nameObjects(client, requestId, accountId, objects);
  const subject = named > 0 ? (await contentSubjects(client, [accountId])).get(accountId)!.pseudonym : null;
  await client.query(
    `UPDATE telemetry_deletion_requests SET local = 'removed', remote = $2, subject = $3 WHERE id = $1`,
    [requestId, named > 0 ? 'pending' : 'not_needed', subject]);
}

/**
 * The learner's request from «Dati inviati»: recorded once per commandId (the same command again, also at the same time, gives the same
 * receipt) and written once in the deletion register. The removal is done by the worker, which takes the account lock: the learner never
 * waits for the telemetry works.
 */
export async function requestTelemetryDeletion(pool: Pool, input: { readonly accountId: string; readonly commandId: string; readonly now: Date }): Promise<{ readonly requestId: string; readonly cursor: string }> {
  return transaction(pool, async (client) => {
    const requestId = randomUUID();
    const inserted = await client.query(
      `INSERT INTO telemetry_deletion_requests (id, account_id, command_id, origin, requested_at, local, remote)
       VALUES ($1, $2, $3, 'learner', $4, 'pending', 'pending') ON CONFLICT (account_id, command_id) DO NOTHING`,
      [requestId, input.accountId, input.commandId, input.now]);
    if (inserted.rowCount) {
      await registerRequest(client, requestId, input.now);
      const cursor = await recordChange(client, requestId, input.now);
      await client.query('UPDATE telemetry_deletion_requests SET receipt_cursor = $2 WHERE id = $1', [requestId, cursor]);
      return { requestId, cursor: cursor! };
    }
    const existing = await client.query<{ id: string; receipt_cursor: string }>(
      'SELECT id, receipt_cursor FROM telemetry_deletion_requests WHERE account_id = $1 AND command_id = $2', [input.accountId, input.commandId]);
    return { requestId: existing.rows[0]!.id, cursor: existing.rows[0]!.receipt_cursor };
  });
}

/**
 * For the deletion of the account (F23), in its transaction, after `lockAccountContents(accountId)` and before the account row goes: removes
 * every telemetry copy of the account and records the request to the collector, by pseudonym only. The request outlives the account (its
 * pseudonym and the identifiers it names are kept with it) and is delivered by the worker. Returns its identifier.
 */
export async function requestAccountTelemetryDeletion(client: PoolClient, input: { readonly accountId: string; readonly now: Date }): Promise<string> {
  const objects = await removeAccountCopies(client, input.accountId, input.now);
  const requestId = await recordRemovedRequest(client, { accountId: input.accountId, origin: 'account_deletion', objects, now: input.now });
  // Nothing of the account is left to be named later: the contributions to the reports go with it.
  await client.query('DELETE FROM quality_report_accounts WHERE account_id = $1', [input.accountId]);
  return requestId;
}

/**
 * For a targeted erasure, in its transaction and under the account lock it holds: one request per account for the copies and reports of the
 * erased sources that the collector may hold (`eraseContentCopies`, `eraseQualityAggregates`). Nothing to name, no request.
 */
export async function requestErasureTelemetryDeletion(client: PoolClient, objects: readonly TelemetryHeldObject[], now: Date): Promise<string[]> {
  const requests: string[] = [];
  for (const accountId of [...new Set(objects.map((object) => object.accountId))].sort()) {
    const own = objects.filter((object) => object.accountId === accountId);
    const named = await client.query(
      `SELECT 1 FROM unnest($1::uuid[]) AS o(id)
       WHERE NOT EXISTS (SELECT 1 FROM telemetry_deletion_items i JOIN telemetry_deletion_requests q ON q.id = i.request_id WHERE i.object_id = o.id AND q.account_id = $2)
       LIMIT 1`, [own.map((object) => object.id), accountId]);
    if (named.rowCount) requests.push(await recordRemovedRequest(client, { accountId, origin: 'targeted_erasure', objects: own, now }));
  }
  return requests;
}

export interface TelemetryDeletionBody {
  readonly requestId: string;
  readonly subject: string;
  readonly copyIds: readonly string[];
  readonly reportIds: readonly string[];
}

/** Sends one deletion request to the collector of `destination`; `delivered` only for a 2xx answer. */
export type TelemetryDeletionSender = (destination: string, body: TelemetryDeletionBody) => Promise<'delivered' | 'refused' | 'uncertain'>;

/**
 * The periodic work of the worker: first the local removal of the learners' requests, under the account lock; then the delivery of every
 * request to the collectors that hold what it names (the destination each copy was sent to; the declared one for copies sent before I16),
 * outside any transaction. A request is retried at every run until it is delivered, or until everything it still names expired.
 */
export async function processTelemetryDeletions(pool: Pool, input: { readonly now: () => Date; readonly destination: string | null; readonly send: TelemetryDeletionSender }): Promise<void> {
  const pending = await pool.query<{ id: string; account_id: string | null }>(
    `SELECT id, account_id FROM telemetry_deletion_requests WHERE local = 'pending' ORDER BY requested_at, id LIMIT $1`, [REQUESTS_PER_RUN]);
  for (const request of pending.rows) {
    await transaction(pool, async (client) => {
      if (request.account_id) await lockContents(client, [request.account_id]);
      const current = await client.query<{ account_id: string | null }>(
        `SELECT account_id FROM telemetry_deletion_requests WHERE id = $1 AND local = 'pending' FOR UPDATE`, [request.id]);
      if (current.rowCount === 0) return;
      const accountId = current.rows[0]!.account_id;
      const now = input.now();
      // An account deleted meanwhile: its deletion already removed everything and asked the collector.
      if (accountId === null) {
        await client.query(`UPDATE telemetry_deletion_requests SET local = 'removed', remote = 'not_needed' WHERE id = $1`, [request.id]);
        return;
      }
      await settleRemoval(client, request.id, accountId, await removeAccountCopies(client, accountId, now));
      await recordChange(client, request.id, now);
    });
  }

  const open = await pool.query<{ id: string; subject: string }>(
    `SELECT id, subject FROM telemetry_deletion_requests WHERE local = 'removed' AND remote = 'pending' ORDER BY requested_at, id LIMIT $1`, [REQUESTS_PER_RUN]);
  for (const request of open.rows) {
    const items = await pool.query<{ level: 'content' | 'quality'; object_id: string; destination: string | null }>(
      'SELECT level, object_id, destination FROM telemetry_deletion_items WHERE request_id = $1 AND delivered_at IS NULL ORDER BY level, object_id', [request.id]);
    const byDestination = new Map<string, typeof items.rows>();
    for (const item of items.rows) {
      const destination = item.destination ?? input.destination;
      if (destination !== null) byDestination.set(destination, [...(byDestination.get(destination) ?? []), item]);
    }
    for (const [destination, group] of byDestination) {
      const outcome = await input.send(destination, {
        requestId: request.id, subject: request.subject,
        copyIds: group.filter((item) => item.level === 'content').map((item) => item.object_id),
        reportIds: group.filter((item) => item.level === 'quality').map((item) => item.object_id),
      }).catch(() => 'refused' as const);
      if (outcome !== 'delivered') continue;
      await pool.query(
        `UPDATE telemetry_deletion_items i SET delivered_at = $2 FROM unnest($3::text[], $4::uuid[]) AS g(level, id)
         WHERE i.request_id = $1 AND i.level = g.level AND i.object_id = g.id AND i.delivered_at IS NULL`,
        [request.id, input.now(), group.map((item) => item.level), group.map((item) => item.object_id)]);
    }
    await transaction(pool, async (client) => {
      const now = input.now();
      const state = await client.query<{ undelivered: string; alive: string }>(
        `SELECT count(*) FILTER (WHERE i.delivered_at IS NULL) AS undelivered, count(*) FILTER (WHERE i.delivered_at IS NULL AND i.expires_at > $2) AS alive
         FROM telemetry_deletion_requests q JOIN telemetry_deletion_items i ON i.request_id = q.id
         WHERE q.id = $1 AND q.remote = 'pending'`, [request.id, now]);
      const undelivered = Number(state.rows[0]?.undelivered ?? 0);
      const alive = Number(state.rows[0]?.alive ?? 0);
      const remote = undelivered === 0 ? 'delivered_unconfirmed' : alive === 0 ? 'undeliverable' : null;
      if (remote === null) return;
      const changed = await client.query(`UPDATE telemetry_deletion_requests SET remote = $2 WHERE id = $1 AND remote = 'pending'`, [request.id, remote]);
      if (changed.rowCount) await recordChange(client, request.id, now);
    });
  }
}

export interface TelemetrySentView {
  readonly subject: string | null;
  readonly sent: readonly {
    readonly level: 'content' | 'quality'; readonly copyId?: string; readonly reportId?: string; readonly destination: string | null;
    readonly period: { readonly from: string; readonly to: string }; readonly collectedAt: string; readonly sentAt: string; readonly expiresAt: string;
    readonly status: 'sent' | 'deletion_requested';
  }[];
  readonly notSent: readonly { readonly level: 'content'; readonly copyId: string; readonly collectedAt: string; readonly expiresAt: string; readonly status: 'prepared' | 'never_sent' }[];
  readonly totals: { readonly sent: number; readonly notSent: number };
  readonly deletionRequests: readonly {
    readonly requestId: string; readonly commandId: string | null; readonly origin: TelemetryDeletionOrigin; readonly requestedAt: string;
    readonly copyIds: readonly string[]; readonly reportIds: readonly string[]; readonly local: TelemetryDeletionLocal; readonly remote: TelemetryDeletionRemote;
  }[];
  readonly cursor: string;
}

/**
 * «Dati inviati» of an account: what was actually sent and is not yet expired (Content copies, and the Quality reports of the instance it
 * contributed to: only that a report left, never its content), what was prepared and not sent or will never be sent, and its deletion
 * requests with their actual state. No text of a copy, no direct identity.
 */
export async function readTelemetrySent(pool: Pool, accountId: string, now: Date): Promise<TelemetrySentView> {
  const iso = (value: Date) => value.toISOString();
  const [subject, sent, notSent, reports, totals, requests, cursor] = await Promise.all([
    pool.query<{ pseudonym: string }>('SELECT pseudonym FROM content_telemetry_subjects WHERE account_id = $1', [accountId]),
    pool.query<{ id: string; destination: string | null; collected_at: Date; sent_at: Date; expires_at: Date; requested: boolean }>(
      `SELECT id, destination, collected_at, sent_at, expires_at, (erased_at IS NOT NULL OR withdrawn_reason = 'deletion_requested') AS requested
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2 AND sent_at IS NOT NULL
       ORDER BY collected_at DESC, id LIMIT $3`, [accountId, now, VIEW_LIMIT]),
    pool.query<{ id: string; collected_at: Date; expires_at: Date; prepared: boolean }>(
      `SELECT id, collected_at, expires_at, record IS NOT NULL AS prepared
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2 AND sent_at IS NULL AND erased_at IS NULL
         AND (record IS NOT NULL OR withdrawn_reason = 'revoked')
       ORDER BY collected_at DESC, id LIMIT $3`, [accountId, now, VIEW_LIMIT]),
    pool.query<{ id: string; destination: string | null; period_from: Date | null; collected_at: Date; sent_at: Date; expires_at: Date; requested: boolean }>(
      `SELECT r.id, r.destination, r.period_from, r.collected_at, r.sent_at, r.expires_at,
              EXISTS (SELECT 1 FROM telemetry_deletion_items i JOIN telemetry_deletion_requests q ON q.id = i.request_id
                      WHERE i.level = 'quality' AND i.object_id = r.id AND q.account_id = $1) AS requested
       FROM quality_report_accounts a JOIN quality_reports r ON r.id = a.report_id
       WHERE a.account_id = $1 AND r.expires_at > $2 AND r.sent_at IS NOT NULL
       ORDER BY r.collected_at DESC, r.id LIMIT $3`, [accountId, now, VIEW_LIMIT]),
    pool.query<{ sent: string; not_sent: string; reports: string }>(
      `SELECT count(*) FILTER (WHERE sent_at IS NOT NULL) AS sent,
              count(*) FILTER (WHERE sent_at IS NULL AND erased_at IS NULL AND (record IS NOT NULL OR withdrawn_reason = 'revoked')) AS not_sent,
              (SELECT count(*) FROM quality_report_accounts a JOIN quality_reports r ON r.id = a.report_id
               WHERE a.account_id = $1 AND r.expires_at > $2 AND r.sent_at IS NOT NULL) AS reports
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2`, [accountId, now]),
    pool.query<{ id: string; command_id: string | null; origin: TelemetryDeletionOrigin; requested_at: Date; local: TelemetryDeletionLocal; remote: TelemetryDeletionRemote; copy_ids: string[]; report_ids: string[] }>(
      `SELECT q.id, q.command_id, q.origin, q.requested_at, q.local, q.remote,
              COALESCE(array_agg(i.object_id ORDER BY i.object_id) FILTER (WHERE i.level = 'content'), '{}') AS copy_ids,
              COALESCE(array_agg(i.object_id ORDER BY i.object_id) FILTER (WHERE i.level = 'quality'), '{}') AS report_ids
       FROM (SELECT * FROM telemetry_deletion_requests WHERE account_id = $1 ORDER BY requested_at DESC, id LIMIT 100) q
       LEFT JOIN telemetry_deletion_items i ON i.request_id = q.id
       GROUP BY q.id, q.command_id, q.origin, q.requested_at, q.local, q.remote
       ORDER BY q.requested_at, q.id`, [accountId]),
    pool.query<{ cursor: string | null }>('SELECT max(event_order)::text AS cursor FROM telemetry_deletion_events WHERE account_id = $1', [accountId]),
  ]);
  return {
    subject: subject.rows[0]?.pseudonym ?? null,
    sent: [
      ...sent.rows.map((row) => ({
        level: 'content' as const, copyId: row.id, destination: row.destination, period: { from: iso(row.collected_at), to: iso(row.collected_at) },
        collectedAt: iso(row.collected_at), sentAt: iso(row.sent_at), expiresAt: iso(row.expires_at), status: row.requested ? 'deletion_requested' as const : 'sent' as const,
      })),
      ...reports.rows.map((row) => ({
        level: 'quality' as const, reportId: row.id, destination: row.destination, period: { from: iso(row.period_from ?? row.collected_at), to: iso(row.collected_at) },
        collectedAt: iso(row.collected_at), sentAt: iso(row.sent_at), expiresAt: iso(row.expires_at), status: row.requested ? 'deletion_requested' as const : 'sent' as const,
      })),
    ],
    notSent: notSent.rows.map((row) => ({
      level: 'content' as const, copyId: row.id, collectedAt: iso(row.collected_at), expiresAt: iso(row.expires_at), status: row.prepared ? 'prepared' as const : 'never_sent' as const,
    })),
    totals: { sent: Number(totals.rows[0]?.sent ?? 0) + Number(totals.rows[0]?.reports ?? 0), notSent: Number(totals.rows[0]?.not_sent ?? 0) },
    deletionRequests: requests.rows.map((row) => ({
      requestId: row.id, commandId: row.command_id, origin: row.origin, requestedAt: iso(row.requested_at),
      copyIds: row.copy_ids, reportIds: row.report_ids, local: row.local, remote: row.remote,
    })),
    cursor: cursor.rows[0]?.cursor ?? '0',
  };
}

/** The changes of the account's requests after `after`, in order, at most `limit`. */
export async function readTelemetryDeletionEvents(pool: Pool, accountId: string, after: string, limit: number): Promise<{ readonly order: string; readonly requestId: string; readonly local: TelemetryDeletionLocal; readonly remote: TelemetryDeletionRemote }[]> {
  const rows = await pool.query<{ event_order: string; request_id: string; local: TelemetryDeletionLocal; remote: TelemetryDeletionRemote }>(
    `SELECT event_order, request_id, local, remote FROM telemetry_deletion_events WHERE account_id = $1 AND event_order > $2 ORDER BY event_order LIMIT $3`,
    [accountId, after, limit]);
  return rows.rows.map((row) => ({ order: row.event_order, requestId: row.request_id, local: row.local, remote: row.remote }));
}

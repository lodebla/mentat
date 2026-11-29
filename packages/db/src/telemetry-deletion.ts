import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import type { TelemetryDeletionRequestView, TelemetrySentView } from '@mentat/contract';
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
type TelemetryDeletionOrigin = TelemetryDeletionRequestView['origin'];
type TelemetryDeletionLocal = TelemetryDeletionRequestView['local'];
type TelemetryDeletionRemote = TelemetryDeletionRequestView['remote'];

/** What «Dati inviati» shows at most per list, newest first; the totals say how many there are. */
const VIEW_LIMIT = 1_000;
/** Requests handled per run of the worker, each in its own transaction. */
const REQUESTS_PER_RUN = 16;
/** The wait before the next delivery of a request not accepted: doubling from the first, up to the last (a dismissed collector). */
const RETRY_FIRST_SECONDS = 5;
const RETRY_LAST_SECONDS = 6 * 3_600;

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

/** Names the copies in the request, except those a request of the same account already named. Returns how many it names. */
async function nameObjects(client: PoolClient, requestId: string, accountId: string, objects: readonly TelemetryHeldObject[]): Promise<number> {
  if (objects.length === 0) return 0;
  const named = await client.query(
    `INSERT INTO telemetry_deletion_items (request_id, object_id, destination, expires_at)
     SELECT $1, o.id, o.destination, o.expires_at
     FROM unnest($2::uuid[], $3::text[], $4::timestamptz[]) AS o(id, destination, expires_at)
     WHERE NOT EXISTS (SELECT 1 FROM telemetry_deletion_items i JOIN telemetry_deletion_requests q ON q.id = i.request_id
                       WHERE i.object_id = o.id AND q.account_id = $5 AND q.id <> $1)
     ON CONFLICT DO NOTHING`,
    [requestId, objects.map((o) => o.id), objects.map((o) => o.destination), objects.map((o) => o.expiresAt), accountId]);
  return named.rowCount ?? 0;
}

/**
 * Removes the local telemetry copies of the account, under its account lock held by the caller, and returns the Content copies the collector
 * may hold. A Content copy keeps only a marker (identifier, expiry), so that its source, which stays, is never prepared again; a copy erased
 * before was already named by its erasure. Quality: the facts of the account still waiting, or reserved by a report in flight, never leave;
 * the reports already sent are aggregates of the instance (at least k learners, no individual value) and stay, until they expire.
 */
async function removeAccountCopies(client: PoolClient, accountId: string, now: Date): Promise<TelemetryHeldObject[]> {
  const copies = await client.query<{ id: string; handed: boolean; destination: string | null; expires_at: Date }>(
    `UPDATE content_telemetry_copies SET record = NULL, category = NULL, withdrawn_at = $2, withdrawn_reason = 'deletion_requested'
     WHERE account_id = $1 AND expires_at > $2 AND erased_at IS NULL AND withdrawn_reason IS DISTINCT FROM 'deletion_requested'
       AND (record IS NOT NULL OR withdrawn_at IS NOT NULL OR attempted_at IS NOT NULL)
     RETURNING id, attempted_at IS NOT NULL AS handed, destination, expires_at`,
    [accountId, now]);
  await client.query(`UPDATE quality_telemetry_sources SET state = 'expired' WHERE account_id = $1 AND state IN ('pending', 'reserved')`, [accountId]);
  return copies.rows.filter((row) => row.handed).map((row) => ({ id: row.id, accountId, destination: row.destination, expiresAt: row.expires_at }));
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
  // The account's contributions to the instance reports go with it: they stay, without anyone to show them to.
  await client.query('DELETE FROM quality_report_accounts WHERE account_id = $1', [input.accountId]);
  return requestId;
}

/**
 * For a targeted erasure, in its transaction and under the account lock it holds: one request per account for the Content copies of the
 * erased sources that the collector may hold (`eraseContentCopies`). Nothing to name, no request.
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
}

/** Sends one deletion request to the collector of `destination`; `delivered` only for a 2xx answer. */
export type TelemetryDeletionSender = (destination: string, body: TelemetryDeletionBody) => Promise<'delivered' | 'refused' | 'uncertain'>;

/**
 * The periodic work of the worker: first the local removal of the learners' requests, under the account lock; then the delivery of the
 * requests due to the collectors that hold what they name (the destination each copy was sent to; the declared one for copies sent before
 * I16), outside any transaction. A request not accepted waits longer and longer before its next delivery (so that a collector that no
 * longer answers does not hold back the others), until it is delivered or everything it still names expired.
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

  // The wait between deliveries is technical pacing, measured on the database's own clock (`clock_timestamp()`); a request whose copies all
  // expired (on the product clock) is settled at once, whatever its wait.
  const open = await pool.query<{ id: string; subject: string }>(
    `SELECT q.id, q.subject FROM telemetry_deletion_requests q
     WHERE q.local = 'removed' AND q.remote = 'pending'
       AND (q.next_attempt_at IS NULL OR q.next_attempt_at <= clock_timestamp()
            OR NOT EXISTS (SELECT 1 FROM telemetry_deletion_items i WHERE i.request_id = q.id AND i.delivered_at IS NULL AND i.expires_at > $1))
     ORDER BY q.next_attempt_at NULLS FIRST, q.requested_at LIMIT $2`, [input.now(), REQUESTS_PER_RUN]);
  for (const request of open.rows) {
    const items = await pool.query<{ object_id: string; destination: string | null }>(
      'SELECT object_id, destination FROM telemetry_deletion_items WHERE request_id = $1 AND delivered_at IS NULL AND expires_at > $2 ORDER BY object_id',
      [request.id, input.now()]);
    const byDestination = new Map<string, string[]>();
    for (const item of items.rows) {
      const destination = item.destination ?? input.destination;
      if (destination !== null) byDestination.set(destination, [...(byDestination.get(destination) ?? []), item.object_id]);
    }
    for (const [destination, copyIds] of byDestination) {
      const outcome = await input.send(destination, { requestId: request.id, subject: request.subject, copyIds }).catch(() => 'uncertain' as const);
      if (outcome !== 'delivered') continue;
      await pool.query(
        'UPDATE telemetry_deletion_items SET delivered_at = $2 WHERE request_id = $1 AND object_id = ANY($3::uuid[]) AND delivered_at IS NULL',
        [request.id, input.now(), copyIds]);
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
      if (remote === null) {
        await client.query(
          `UPDATE telemetry_deletion_requests SET attempts = attempts + 1,
             next_attempt_at = clock_timestamp() + make_interval(secs => least($3::float8, $2::float8 * power(2, least(attempts, 20))))
           WHERE id = $1`,
          [request.id, RETRY_FIRST_SECONDS, RETRY_LAST_SECONDS]);
        return;
      }
      const changed = await client.query(`UPDATE telemetry_deletion_requests SET remote = $2 WHERE id = $1 AND remote = 'pending'`, [request.id, remote]);
      if (changed.rowCount) await recordChange(client, request.id, now);
    });
  }
}

/** A copy listed as not sent: prepared, withdrawn by a revocation, or handed without a telling answer; never one a request named. */
const NOT_SENT = `sent_at IS NULL AND erased_at IS NULL AND withdrawn_reason IS DISTINCT FROM 'deletion_requested'
  AND (record IS NOT NULL OR withdrawn_reason = 'revoked' OR uncertain_at IS NOT NULL)`;

/**
 * «Dati inviati» of an account: what was actually sent and is not yet expired (Content copies, and the Quality reports of the instance it
 * contributed to: only that a report left, never its content), what was prepared and not sent, will never be sent or has an unknown
 * outcome, and its deletion requests with their actual state. No text of a copy, no direct identity. Read in one snapshot, so that the
 * cursor matches the lists.
 */
export async function readTelemetrySent(pool: Pool, accountId: string, now: Date): Promise<TelemetrySentView> {
  const iso = (value: Date) => value.toISOString();
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const subject = await client.query<{ pseudonym: string }>('SELECT pseudonym FROM content_telemetry_subjects WHERE account_id = $1', [accountId]);
    const sent = await client.query<{ id: string; destination: string | null; collected_at: Date; sent_at: Date; expires_at: Date; requested: boolean }>(
      `SELECT id, destination, collected_at, sent_at, expires_at, (erased_at IS NOT NULL OR withdrawn_reason = 'deletion_requested') AS requested
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2 AND sent_at IS NOT NULL
       ORDER BY collected_at DESC, id LIMIT $3`, [accountId, now, VIEW_LIMIT]);
    const notSent = await client.query<{ id: string; collected_at: Date; expires_at: Date; status: 'prepared' | 'never_sent' | 'uncertain' }>(
      `SELECT id, collected_at, expires_at,
              CASE WHEN uncertain_at IS NOT NULL THEN 'uncertain' WHEN record IS NOT NULL THEN 'prepared' ELSE 'never_sent' END AS status
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2 AND ${NOT_SENT}
       ORDER BY collected_at DESC, id LIMIT $3`, [accountId, now, VIEW_LIMIT]);
    const reports = await client.query<{ id: string; destination: string | null; period_from: Date | null; collected_at: Date; sent_at: Date; expires_at: Date }>(
      `SELECT r.id, r.destination, r.period_from, r.collected_at, r.sent_at, r.expires_at
       FROM quality_report_accounts a JOIN quality_reports r ON r.id = a.report_id
       WHERE a.account_id = $1 AND r.expires_at > $2 AND r.sent_at IS NOT NULL
       ORDER BY r.collected_at DESC, r.id LIMIT $3`, [accountId, now, VIEW_LIMIT]);
    const totals = await client.query<{ sent: string; not_sent: string; reports: string }>(
      `SELECT count(*) FILTER (WHERE sent_at IS NOT NULL) AS sent, count(*) FILTER (WHERE ${NOT_SENT}) AS not_sent,
              (SELECT count(*) FROM quality_report_accounts a JOIN quality_reports r ON r.id = a.report_id
               WHERE a.account_id = $1 AND r.expires_at > $2 AND r.sent_at IS NOT NULL) AS reports
       FROM content_telemetry_copies WHERE account_id = $1 AND expires_at > $2`, [accountId, now]);
    const requests = await client.query<{ id: string; command_id: string | null; origin: TelemetryDeletionOrigin; requested_at: Date; local: TelemetryDeletionLocal; remote: TelemetryDeletionRemote; copy_ids: string[] }>(
      `SELECT q.id, q.command_id, q.origin, q.requested_at, q.local, q.remote,
              COALESCE(array_agg(i.object_id ORDER BY i.object_id) FILTER (WHERE i.object_id IS NOT NULL), '{}') AS copy_ids
       FROM (SELECT * FROM telemetry_deletion_requests WHERE account_id = $1 ORDER BY requested_at DESC, id LIMIT 100) q
       LEFT JOIN telemetry_deletion_items i ON i.request_id = q.id
       GROUP BY q.id, q.command_id, q.origin, q.requested_at, q.local, q.remote
       ORDER BY q.requested_at, q.id`, [accountId]);
    const cursor = await client.query<{ cursor: string | null }>('SELECT max(event_order)::text AS cursor FROM telemetry_deletion_events WHERE account_id = $1', [accountId]);
    await client.query('COMMIT');
    return {
      subject: subject.rows[0]?.pseudonym ?? null,
      sent: [
        ...sent.rows.map((row) => ({
          level: 'content' as const, copyId: row.id, destination: row.destination, period: { from: iso(row.collected_at), to: iso(row.collected_at) },
          collectedAt: iso(row.collected_at), sentAt: iso(row.sent_at), expiresAt: iso(row.expires_at), status: row.requested ? 'deletion_requested' as const : 'sent' as const,
        })),
        ...reports.rows.map((row) => ({
          level: 'quality' as const, reportId: row.id, destination: row.destination, period: { from: iso(row.period_from ?? row.collected_at), to: iso(row.collected_at) },
          collectedAt: iso(row.collected_at), sentAt: iso(row.sent_at), expiresAt: iso(row.expires_at), status: 'sent' as const,
        })),
      ],
      notSent: notSent.rows.map((row) => ({ level: 'content' as const, copyId: row.id, collectedAt: iso(row.collected_at), expiresAt: iso(row.expires_at), status: row.status })),
      totals: { sent: Number(totals.rows[0]?.sent ?? 0) + Number(totals.rows[0]?.reports ?? 0), notSent: Number(totals.rows[0]?.not_sent ?? 0) },
      deletionRequests: requests.rows.map((row) => ({
        requestId: row.id, commandId: row.command_id, origin: row.origin, requestedAt: iso(row.requested_at),
        copyIds: row.copy_ids, local: row.local, remote: row.remote,
      })),
      cursor: cursor.rows[0]?.cursor ?? '0',
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The changes of the account's requests after `after`, in order, at most `limit`. */
export async function readTelemetryDeletionEvents(pool: Pool, accountId: string, after: string, limit: number): Promise<{ readonly order: string; readonly requestId: string; readonly local: TelemetryDeletionLocal; readonly remote: TelemetryDeletionRemote }[]> {
  const rows = await pool.query<{ event_order: string; request_id: string; local: TelemetryDeletionLocal; remote: TelemetryDeletionRemote }>(
    `SELECT event_order, request_id, local, remote FROM telemetry_deletion_events WHERE account_id = $1 AND event_order > $2 ORDER BY event_order LIMIT $3`,
    [accountId, after, limit]);
  return rows.rows.map((row) => ({ order: row.event_order, requestId: row.request_id, local: row.local, remote: row.remote }));
}

/**
 * F23, for the administrator: the state of the latest removal requests of the instance (`limit` most recent), also of accounts deleted
 * since. Identifier, origin, date and states only: no account, pseudonym or copy.
 */
export async function listTelemetryDeletionRequests(pool: Pool, limit = 200): Promise<{ readonly requestId: string; readonly origin: TelemetryDeletionOrigin; readonly requestedAt: string; readonly local: TelemetryDeletionLocal; readonly remote: TelemetryDeletionRemote }[]> {
  const rows = await pool.query<{ id: string; origin: TelemetryDeletionOrigin; requested_at: Date; local: TelemetryDeletionLocal; remote: TelemetryDeletionRemote }>(
    'SELECT id, origin, requested_at, local, remote FROM telemetry_deletion_requests ORDER BY requested_at DESC, id LIMIT $1', [limit]);
  return rows.rows.map((row) => ({ requestId: row.id, origin: row.origin, requestedAt: row.requested_at.toISOString(), local: row.local, remote: row.remote }));
}

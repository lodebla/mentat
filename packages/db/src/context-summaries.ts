import { randomUUID } from 'node:crypto';
import { Client, type Pool, type PoolClient } from 'pg';
import { appendProjectEvent } from './assessment';
import { isProjectArchived } from './object-lifecycle';
import type { CompactionEntry, SummaryAttachment, SummaryAttachmentStatus, SummaryKind } from '@mentat/engine';

type Queryable = Pool | PoolClient;

/**
 * Takes an advisory lock on a connection of its own, outside the pool, and returns what releases it (closing the connection frees
 * the lock even if the release is never reached). Whoever holds it keeps working with the pool, and whoever waits for it holds
 * no pooled connection. Cancellation interrupts acquisition, not ownership: even after the provider stops, a summary transaction
 * may still be committing. The caller releases the lock in its finally block once the protected work has settled.
 */
export async function lockOutsidePool(pool: Pool, key: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  signal?.throwIfAborted();
  const client = new Client(pool.options);
  client.on('error', () => undefined);
  const close = () => { void client.end().catch(() => undefined); };
  signal?.addEventListener('abort', close, { once: true });
  try {
    await client.connect();
    await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
    signal?.throwIfAborted();
  } catch (error) {
    await client.end().catch(() => undefined);
    throw error;
  } finally {
    signal?.removeEventListener('abort', close);
  }
  return () => client.end().catch(() => undefined);
}

export interface SummarySourceEntry extends CompactionEntry {
  readonly text: string;
  readonly attachments: readonly SummaryAttachment[];
}

export interface StoredSummary {
  readonly id: string;
  readonly kind: SummaryKind;
  readonly sessionId: string | null;
  readonly text: string;
  readonly firstSeq: number;
  readonly coveredSeq: number;
  readonly attachmentIds: readonly string[];
}

const STALE_DEPENDENCY = `EXISTS (SELECT 1 FROM unnest(s.attachment_ids) dependency
  WHERE NOT EXISTS (SELECT 1 FROM project_attachments a WHERE a.id = dependency AND a.status = 'active'))`;

/**
 * A summary that derives from an attachment that is no longer active (archived, deleted or gone with its session) is never
 * used again, even if the attachment returns: the next call generates a new one from the log with the placeholders.
 * Archiving and deletion call `invalidateSummariesForAttachments` in their own transaction; this sweep also catches any
 * path that changed the attachment without it.
 */
export async function invalidateStaleSummaries(client: Queryable, projectId: string, now: Date): Promise<number> {
  const result = await client.query(
    `UPDATE context_summaries s
     SET invalidated_at = $2,
         invalidation_reason = CASE WHEN EXISTS (SELECT 1 FROM unnest(s.attachment_ids) dependency
           WHERE NOT EXISTS (SELECT 1 FROM project_attachments a WHERE a.id = dependency AND a.status <> 'deleted')) THEN 'source_deleted' ELSE 'source_archived' END
     WHERE s.project_id = $1 AND s.invalidated_at IS NULL AND ${STALE_DEPENDENCY}`,
    [projectId, now],
  );
  return result.rowCount ?? 0;
}

/** The invalidation point for attachment archiving and deletion: call it in the transaction that changes the attachments. */
export async function invalidateSummariesForAttachments(client: Queryable, attachmentIds: readonly string[], reason: 'source_archived' | 'source_deleted', now: Date): Promise<number> {
  if (attachmentIds.length === 0) return 0;
  const result = await client.query(
    `UPDATE context_summaries SET invalidated_at = $3, invalidation_reason = $2
     WHERE invalidated_at IS NULL AND attachment_ids && $1::uuid[]`,
    [attachmentIds, reason, now],
  );
  return result.rowCount ?? 0;
}

interface SummaryRow { id: string; kind: SummaryKind; session_id: string | null; text: string; first_seq: number; covered_seq: number; attachment_ids: string[] }

const toSummary = (row: SummaryRow): StoredSummary => ({
  id: row.id, kind: row.kind, sessionId: row.session_id, text: row.text, firstSeq: Number(row.first_seq), coveredSeq: Number(row.covered_seq), attachmentIds: row.attachment_ids,
});

/** The most recent summary of this scope that can still be used: `sessionId` null is the project-wide chat summary. */
export async function latestUsableSummary(client: Queryable, input: { projectId: string; kind: SummaryKind; sessionId: string | null; now: Date }): Promise<StoredSummary | null> {
  await invalidateStaleSummaries(client, input.projectId, input.now);
  const result = await client.query<SummaryRow>(
    `SELECT id, kind, session_id, text, first_seq, covered_seq, attachment_ids FROM context_summaries
     WHERE project_id = $1 AND kind = $2 AND session_id IS NOT DISTINCT FROM $3::uuid AND invalidated_at IS NULL
     ORDER BY covered_seq DESC, created_at DESC LIMIT 1`,
    [input.projectId, input.kind, input.sessionId],
  );
  return result.rows[0] ? toSummary(result.rows[0]) : null;
}

/** The summary again when it is still stored and usable, null when an erasure or an invalidation removed it after it was read. */
export async function confirmSummary(client: Queryable, summary: StoredSummary | null): Promise<StoredSummary | null> {
  if (!summary) return null;
  const result = await client.query(`SELECT 1 FROM context_summaries s WHERE s.id = $1 AND s.invalidated_at IS NULL AND NOT ${STALE_DEPENDENCY}`, [summary.id]);
  return result.rowCount ? summary : null;
}

/** What the Tutor wrote in a block, as the learner can read it: a prediction's result only in the chat that confirmed it. */
function blockText(block: { type: string; content: Record<string, unknown>; semantic_summary: string; value: { choice?: number } | null }): string {
  if (block.type === 'coding') return `[esercizio di codice: ${block.semantic_summary}]`;
  const { content } = block;
  const list = (items: unknown): string => (Array.isArray(items) ? items.map(String).join('; ') : '');
  const details = block.type === 'steps'
    ? (Array.isArray(content.steps) ? content.steps.map((step: { text: string }, index: number) => `${index + 1}. ${step.text}`).join(' ') : '')
    : block.type === 'compare'
      ? `alternative: ${list(content.alternatives)}. criteri: ${list(content.criteria)}. celle: ${Array.isArray(content.cells) ? content.cells.map(list).join(' | ') : ''}`
      : (() => {
        const options = Array.isArray(content.options) ? content.options.map(String) : [];
        const choice = block.value?.choice;
        const reveal = content.reveal as { text?: string } | undefined;
        return `domanda: ${String(content.question)}. opzioni: ${options.join('; ')}${choice === undefined ? '' : `. scelta: ${options[choice - 1] ?? choice}. risultato: ${reveal?.text ?? ''}`}`;
      })();
  return `[blocco ${block.type}: ${block.semantic_summary} ${details}]`;
}

const citedAttachmentIds = (citations: unknown): string[] => (Array.isArray(citations)
  ? citations.flatMap((citation: { source?: { sourceKind?: string; attachmentId?: string } }) => (citation?.source?.sourceKind === 'attachment' && typeof citation.source.attachmentId === 'string' ? [citation.source.attachmentId] : []))
  : []);

/**
 * The delivered, uninterrupted entries after `afterSeq` (of one session, or of the whole project when `sessionId` is null).
 * The run stops before the first learner message still queued: it is delivered later without changing its sequence, so a
 * summary covering entries beyond it would never fold it in. Each entry carries the content of its blocks and the attachments it
 * sent or cites.
 */
export async function readSummarySources(client: Queryable, input: { projectId: string; sessionId: string | null; afterSeq: number }): Promise<SummarySourceEntry[]> {
  const entries = await client.query<{ id: string; seq: number; author: 'learner' | 'tutor'; text: string; action: string | null; citations: unknown; answered: boolean }>(
    `SELECT e.id, e.seq, e.author, e.text, e.action, e.citations,
            EXISTS (SELECT 1 FROM tutor_entries reply WHERE reply.reply_to_entry_id = e.id AND reply.delivery_status = 'delivered') AS answered
     FROM tutor_study_entries e
     WHERE e.project_id = $1 AND ($2::uuid IS NULL OR e.session_id = $2) AND e.seq > $3 AND NOT e.interrupted AND e.delivery_status = 'delivered' AND e.teach_back IS NULL
       AND NOT EXISTS (SELECT 1 FROM tutor_entries queued WHERE queued.project_id = $1 AND ($2::uuid IS NULL OR queued.session_id = $2)
                       AND queued.seq > $3 AND queued.seq < e.seq AND queued.delivery_status = 'queued')
     ORDER BY e.seq`,
    [input.projectId, input.sessionId, input.afterSeq],
  );
  const ids = entries.rows.map((row) => row.id);
  const attachments = await readEntryAttachments(client, ids);
  const cited = await readAttachmentsById(client, input.projectId, [...new Set(entries.rows.flatMap((row) => citedAttachmentIds(row.citations)))]);
  const blocks = ids.length === 0 ? [] : (await client.query<{ entry_id: string; type: string; content: Record<string, unknown>; semantic_summary: string; value: { choice?: number } | null }>(
    `SELECT b.entry_id, b.type, b.content, b.semantic_summary, e.value FROM tutor_blocks b
     LEFT JOIN LATERAL (SELECT value FROM artifact_events WHERE artifact_id = b.id AND kind = 'prediction_chosen'
       AND presentation_session_id = $2 AND NOT EXISTS (SELECT 1 FROM artifact_events x WHERE x.artifact_id=b.id AND x.kind='report')) e ON true
     WHERE b.entry_id = ANY($1::uuid[]) ORDER BY b.id`, [ids, input.sessionId])).rows;
  return entries.rows.map((row) => {
    const own = attachments.get(row.id) ?? [];
    const reached = cited.filter((attachment) => citedAttachmentIds(row.citations).includes(attachment.attachmentId) && !own.some((item) => item.attachmentId === attachment.attachmentId));
    const text = [row.text, ...blocks.filter((block) => block.entry_id === row.id).map(blockText)].join('\n');
    return { entryId: row.id, seq: Number(row.seq), author: row.author, text, action: row.action, answeredBy: row.answered, attachments: [...own, ...reached] };
  });
}

/** Attachments sent with the given messages, by message entry; archived and deleted ones keep their name for the placeholder. */
export async function readEntryAttachments(client: Queryable, entryIds: readonly string[]): Promise<Map<string, SummaryAttachment[]>> {
  const map = new Map<string, SummaryAttachment[]>();
  if (entryIds.length === 0) return map;
  const rows = await client.query<{ message_entry_id: string; id: string; name: string; status: SummaryAttachmentStatus }>(
    'SELECT message_entry_id, id, name, status FROM project_attachments WHERE message_entry_id = ANY($1::uuid[]) ORDER BY message_entry_id, position', [entryIds]);
  for (const row of rows.rows) {
    const list = map.get(row.message_entry_id) ?? [];
    list.push({ attachmentId: row.id, name: row.name, status: row.status });
    map.set(row.message_entry_id, list);
  }
  return map;
}

/** Name and status of attachments by ID, for the dependencies of a summary (an ID that no longer exists is simply absent). */
export async function readAttachmentsById(client: Queryable, projectId: string, ids: readonly string[]): Promise<SummaryAttachment[]> {
  if (ids.length === 0) return [];
  const rows = await client.query<{ id: string; name: string; status: SummaryAttachmentStatus }>(
    'SELECT id, name, status FROM project_attachments WHERE project_id = $1 AND id = ANY($2::uuid[]) ORDER BY sent_at, command_id, position', [projectId, ids]);
  return rows.rows.map((row) => ({ attachmentId: row.id, name: row.name, status: row.status }));
}

export interface NewSummary {
  readonly accountId: string;
  readonly projectId: string;
  readonly sessionId: string | null;
  readonly kind: SummaryKind;
  readonly text: string;
  readonly firstSeq: number;
  readonly coveredSeq: number;
  readonly sourceEntryIds: readonly string[];
  readonly basedOnId: string | null;
  readonly attachmentIds: readonly string[];
  readonly modelConfigId: string;
  readonly now: Date;
}

/**
 * Stores a summary generated outside any transaction, unless a source disappeared in the meantime (an erasure, an archived
 * attachment, the summary it extends): a summary of content that no longer exists is discarded, never stored.
 */
export async function storeSummary(pool: Pool, input: NewSummary): Promise<StoredSummary | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const project = await client.query('SELECT 1 FROM projects WHERE id = $1 AND account_id = $2 FOR SHARE', [input.projectId, input.accountId]);
    const entries = await client.query<{ count: string }>('SELECT count(*) FROM tutor_entries WHERE project_id = $1 AND id = ANY($2::uuid[])', [input.projectId, input.sourceEntryIds]);
    const attachments = await client.query<{ count: string }>("SELECT count(*) FROM project_attachments WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status = 'active'", [input.projectId, input.attachmentIds]);
    const base = input.basedOnId ? await client.query('SELECT 1 FROM context_summaries WHERE id = $1 AND invalidated_at IS NULL', [input.basedOnId]) : null;
    const session = input.sessionId ? await client.query('SELECT 1 FROM learning_sessions WHERE id = $1 AND project_id = $2', [input.sessionId, input.projectId]) : null;
    if (!project.rowCount || Number(entries.rows[0]?.count) !== input.sourceEntryIds.length || Number(attachments.rows[0]?.count) !== input.attachmentIds.length
      || (base && !base.rowCount) || (session && !session.rowCount) || await isProjectArchived(client, input.projectId)) {
      await client.query('ROLLBACK');
      return null;
    }
    const id = randomUUID();
    await client.query(
      `INSERT INTO context_summaries (id, account_id, project_id, session_id, kind, text, first_seq, covered_seq, source_entry_ids, based_on_id, attachment_ids, model_config_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::uuid[], $10, $11::uuid[], $12, $13)`,
      [id, input.accountId, input.projectId, input.sessionId, input.kind, input.text, input.firstSeq, input.coveredSeq, input.sourceEntryIds, input.basedOnId, input.attachmentIds, input.modelConfigId, input.now],
    );
    await client.query('COMMIT');
    return { id, kind: input.kind, sessionId: input.sessionId, text: input.text, firstSeq: input.firstSeq, coveredSeq: input.coveredSeq, attachmentIds: input.attachmentIds };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface SummaryAttemptRecord {
  readonly accountId: string;
  readonly projectId: string;
  readonly kind: SummaryKind;
  /** The session of a compaction or continuity attempt; `null` for the chat summary of the whole project. */
  readonly sessionId: string | null;
  readonly attemptNumber: number;
  readonly modelConfigId: string | null;
  readonly outcome: 'stored' | 'discarded' | 'failed' | 'unavailable';
  readonly failure?: string;
  readonly startedAt: Date;
  readonly durationMs: number | null;
  readonly tokenUsage?: Record<string, number> | null;
  readonly costUsd?: number | null;
  readonly costProvenance?: string | null;
}

/**
 * Diagnostic fact about one generation attempt; a project deleted meanwhile takes it along with the rest, and so does a session erased meanwhile: the insert runs under
 * the lock of the project the erasure takes (the session is deleted, and its attempts with it, after this commits), and nothing is recorded if the erasure already ran. An attempt that has a
 * cost to read also publishes it as a fact (`costs_updated`), because nothing else tells an open tab that the consumption of the session changed.
 */
export async function recordSummaryAttempt(pool: Pool, record: SummaryAttemptRecord & { readonly recordedAt: Date }): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The lock of the project comes first, as in the erasure (project, then its rows): the session is read under it, so the erasure either ran before (nothing is recorded) or runs after
    // this commits and takes the attempt with the session.
    const project = await client.query('SELECT id FROM projects WHERE id = $1 AND account_id = $2 FOR UPDATE', [record.projectId, record.accountId]);
    const session = record.sessionId === null ? null : await client.query('SELECT 1 FROM learning_sessions WHERE id = $1 AND project_id = $2', [record.sessionId, record.projectId]);
    if (project.rowCount === 0 || (session && session.rowCount === 0)) { await client.query('ROLLBACK'); return; }
    const inserted = await client.query(
      `INSERT INTO context_summary_attempts (id, account_id, project_id, kind, attempt_number, model_config_id, outcome, failure, started_at, duration_ms, token_usage, cost_usd, cost_provenance, session_id)
       SELECT $1::uuid, $2::uuid, p.id, $4::text, $5::integer, $6::text, $7::text, $8::text, $9::timestamptz, $10::integer, $11::jsonb, $12::numeric, $13::text, $14::uuid FROM projects p WHERE p.id = $3::uuid AND p.account_id = $2::uuid`,
      [randomUUID(), record.accountId, record.projectId, record.kind, record.attemptNumber, record.modelConfigId, record.outcome, record.failure ?? null, record.startedAt, record.durationMs,
        record.tokenUsage ? JSON.stringify(record.tokenUsage) : null, record.costUsd ?? null, record.costProvenance ?? null, record.sessionId]);
    // The attempt stays as a diagnostic row; an archived project announces nothing more (R14).
    if (inserted.rowCount === 1 && record.outcome !== 'unavailable' && !await isProjectArchived(client, record.projectId)) {
      await appendProjectEvent(client, {
        projectId: record.projectId, sessionId: record.sessionId, type: 'costs_updated', now: record.recordedAt, refs: { projectId: record.projectId, ...(record.sessionId ? { sessionId: record.sessionId } : {}) },
        data: { sessionId: record.sessionId },
      });
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

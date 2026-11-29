import type { Pool, PoolClient } from 'pg';
import { attachmentPlaceholder, decideAttachmentRestore, type AttachmentRestoreLimits } from '@mentat/engine';
import { appendProjectEvent, completedReceipt, runCommand, storeCommand, type CommandOutcome } from './assessment';
import { invalidateSummariesForAttachments } from './context-summaries';
import { countItemsCitingAttachment, retireItemsForArchivedSource } from './exercise-retirement';

/**
 * Archiving a source (§ «Archiviare una fonte senza perdere lo storico»). The attachment stops being offered for ordinary reads and for new
 * generations at once; the pool items that cite it are retired and replaced; the exercise already open is completed on the excerpts it
 * already shows and is evaluated on them. Answers, embedded excerpts and evidences are never touched, and a restore does not reinstate items.
 */

/** The administrations shown and not yet evaluated that hold an excerpt of the attachment. Items embed canonical (lowercase) ids: the id given is an UUID, not a string. */
async function openExercisesCiting(client: Pool | PoolClient, projectId: string, attachmentId: string): Promise<string[]> {
  const rows = await client.query<{ id: string }>(
    `SELECT id FROM exercise_administrations WHERE project_id = $1 AND evaluation_status IN ('awaiting_answer', 'pending') AND position($2 in item::text) > 0 ORDER BY shown_at, id`, [projectId, attachmentId.toLowerCase()]);
  return rows.rows.map((row) => row.id);
}

const noticeFor = (replaced: number, open: number, restoreWindowDays: number): string => {
  const replacement = replaced === 0 ? 'Nessun esercizio del pool è basato su questo file.'
    : replaced === 1 ? '1 esercizio basato su questo file verrà sostituito con uno nuovo, preparato senza il file.'
    : `${replaced} esercizi basati su questo file verranno sostituiti con altri nuovi, preparati senza il file.`;
  const opened = open === 0 ? '' : open === 1 ? ' L’esercizio già aperto si completa sugli estratti già incorporati e mostrati, usati anche per valutarlo.'
    : ` Gli ${open} esercizi già aperti si completano sugli estratti già incorporati e mostrati, usati anche per valutarli.`;
  return `${replacement}${opened} Non avvengono nuove letture del file archiviato né nuove somministrazioni che lo citino. Le risposte del Tutor che lo citavano restano nella conversazione, e le risposte e gli esercizi già svolti restano nello storico. `
    + `Puoi ripristinare lo stesso file entro ${restoreWindowDays} giorni, se c’è spazio nel progetto: il ripristino non reintegra gli esercizi sostituiti. Dopo ${restoreWindowDays} giorni il file verrà cancellato definitivamente.`;
};

export async function previewAttachmentArchive(pool: Pool, input: { accountId: string; projectId: string; attachmentId: string; restoreWindowDays: number }) {
  const attachment = await pool.query<{ name: string; status: 'active' | 'archived' }>(
    `SELECT name, status FROM project_attachments WHERE id = $1 AND project_id = $2 AND account_id = $3 AND status <> 'deleted'`, [input.attachmentId, input.projectId, input.accountId]);
  const row = attachment.rows[0];
  if (!row) return null;
  const replacedExercises = await countItemsCitingAttachment(pool, input.projectId, input.attachmentId);
  const openExercises = await openExercisesCiting(pool, input.projectId, input.attachmentId);
  return { attachmentId: input.attachmentId, name: row.name, status: row.status, replacedExercises, openExercises, restoreWindowDays: input.restoreWindowDays, notice: noticeFor(replacedExercises, openExercises.length, input.restoreWindowDays) };
}

/** The works to hand to the queue after COMMIT are returned with the outcome (the first one is also the receipt's `queueWorkId`). */
export async function archiveAttachment(pool: Pool, input: { accountId: string; projectId: string; commandId: string; attachmentId: string; now: Date }): Promise<{ outcome: CommandOutcome; queuedWorkIds: string[] }> {
  let queuedWorkIds: string[] = [];
  const outcome = await runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'archive_attachment', payload: { attachmentId: input.attachmentId }, now: input.now }, async (scope) => {
    const { client } = scope;
    const attachment = (await client.query<{ name: string; status: string }>(
      `SELECT name, status FROM project_attachments WHERE id = $1 AND project_id = $2 AND account_id = $3 FOR UPDATE`, [input.attachmentId, input.projectId, input.accountId])).rows[0];
    if (!attachment || attachment.status === 'deleted') return { kind: 'not_found' };
    if (attachment.status === 'archived') return { kind: 'conflict', conflictType: 'attachment_already_archived', factId: input.attachmentId, message: 'This attachment is already archived.' };
    const openExercises = await openExercisesCiting(client, input.projectId, input.attachmentId);
    await client.query(`UPDATE project_attachments SET status = 'archived', archived_at = $2 WHERE id = $1`, [input.attachmentId, input.now]);
    await invalidateSummariesForAttachments(client, [input.attachmentId], 'source_archived', input.now);
    const retirements = await retireItemsForArchivedSource(client, { accountId: input.accountId, projectId: input.projectId, attachmentId: input.attachmentId, now: input.now, causedBy: input.commandId });
    queuedWorkIds = retirements.queued;
    const event = await appendProjectEvent(client, {
      projectId: input.projectId, type: 'attachment_archived', now: input.now, causedBy: input.commandId, refs: { attachmentId: input.attachmentId },
      data: { attachmentId: input.attachmentId, name: attachment.name, replacedExercises: retirements.retired, openExercises, archivedAt: input.now.toISOString() },
    });
    const receipt = completedReceipt({ commandId: input.commandId, projectId: input.projectId, now: input.now }, { attachmentId: input.attachmentId }, event.seq);
    await storeCommand(scope, receipt, event.seq, queuedWorkIds[0] ?? null);
    return { kind: 'completed', receipt, queueWorkId: queuedWorkIds[0] ?? null };
  });
  return { outcome, queuedWorkIds };
}

const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * The attachments of the project that a value names and that are no longer active (archived or deleted), by canonical id, with their
 * placeholder. An archived source is not read again: what the Tutor or a generator is handed anew must not carry its text.
 */
export async function inactiveSourcePlaceholders(client: Pool | PoolClient, projectId: string, value: unknown): Promise<Map<string, string>> {
  const ids = [...new Set((JSON.stringify(value)?.match(uuidPattern) ?? []).map((id) => id.toLowerCase()))];
  if (ids.length === 0) return new Map();
  const rows = await client.query<{ id: string; name: string; status: 'archived' | 'deleted' }>(
    `SELECT id, name, status FROM project_attachments WHERE project_id = $1 AND id = ANY($2::uuid[]) AND status <> 'active'`, [projectId, ids]);
  return new Map(rows.rows.flatMap((row) => { const placeholder = attachmentPlaceholder({ attachmentId: row.id, status: row.status, name: row.name }); return placeholder ? [[row.id, placeholder] as const] : []; }));
}

/** The same value with the text of every excerpt, citation, read or search hit of an inactive source replaced by its placeholder; nothing else changes. */
export function withoutInactiveSourceContent<T>(value: T, inactive: ReadonlyMap<string, string>): T {
  if (inactive.size === 0) return value;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== 'object' || node === null) return node;
    const entries: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
    const source = entries.source;
    const attachmentId = typeof source === 'object' && source !== null && 'attachmentId' in source && typeof source.attachmentId === 'string' ? source.attachmentId.toLowerCase() : null;
    const placeholder = attachmentId ? inactive.get(attachmentId) : undefined;
    if (!placeholder) return entries;
    // `content` is an excerpt or a read; `line` is a hit of the code search.
    return { ...entries, ...(typeof entries.content === 'string' ? { content: placeholder } : {}), ...(typeof entries.line === 'string' ? { line: placeholder } : {}) };
  };
  return walk(value) as T;
}

const restoreConflicts = {
  not_archived: 'attachment_not_archived',
  deleted: 'attachment_deleted',
  expired: 'attachment_restore_expired',
  project_limit: 'attachment_restore_over_limit',
} as const;

/**
 * «Ripristina» (G15): the same attachment — identity, copy, stable logical path — becomes active again, within the window from the archiving
 * and only if the active bytes of the project plus its own stay within the limit. It runs in the command shell, which holds the project lock:
 * two restores near the limit are decided one after the other, each on the bytes the other left. Nothing else is touched: retired items stay
 * retired, replacements stay, summaries invalidated by the archiving are not revived (the next one is generated from the log), and a refusal
 * changes neither the state nor any count.
 */
export async function restoreAttachment(pool: Pool, input: { accountId: string; projectId: string; commandId: string; attachmentId: string; now: Date; limits: AttachmentRestoreLimits }): Promise<CommandOutcome> {
  return runCommand(pool, { accountId: input.accountId, projectId: input.projectId, commandId: input.commandId, commandType: 'restore_attachment', payload: { attachmentId: input.attachmentId }, now: input.now }, async (scope) => {
    const { client } = scope;
    const attachment = (await client.query<{ name: string; status: 'active' | 'archived' | 'deleted'; byte_size: number; archived_at: Date | null }>(
      `SELECT name, status, byte_size, archived_at FROM project_attachments WHERE id = $1 AND project_id = $2 AND account_id = $3 FOR UPDATE`, [input.attachmentId, input.projectId, input.accountId])).rows[0];
    if (!attachment) return { kind: 'not_found' };
    const active = await client.query<{ bytes: string }>(`SELECT COALESCE(sum(byte_size), 0)::text AS bytes FROM project_attachments WHERE project_id = $1 AND status = 'active'`, [input.projectId]);
    const decision = decideAttachmentRestore({ attachment: { status: attachment.status, byteSize: attachment.byte_size, archivedAt: attachment.archived_at }, activeBytes: Number(active.rows[0]?.bytes ?? 0), now: input.now }, input.limits);
    if (decision.kind === 'refused') return { kind: 'conflict', conflictType: restoreConflicts[decision.reason], factId: input.attachmentId, message: decision.message };
    await client.query(`UPDATE project_attachments SET status = 'active', archived_at = NULL WHERE id = $1`, [input.attachmentId]);
    const event = await appendProjectEvent(client, {
      projectId: input.projectId, type: 'attachment_restored', now: input.now, causedBy: input.commandId, refs: { attachmentId: input.attachmentId },
      data: { attachmentId: input.attachmentId, name: attachment.name, restoredAt: input.now.toISOString() },
    });
    const receipt = completedReceipt({ commandId: input.commandId, projectId: input.projectId, now: input.now }, { attachmentId: input.attachmentId }, event.seq);
    await storeCommand(scope, receipt, event.seq, null);
    return { kind: 'completed', receipt, queueWorkId: null };
  });
}

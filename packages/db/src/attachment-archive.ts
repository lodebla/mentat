import type { Pool, PoolClient } from 'pg';
import { attachmentPlaceholder } from '@mentat/engine';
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

const noticeFor = (replaced: number, open: number): string => {
  const replacement = replaced === 0 ? 'Nessun esercizio del pool è basato su questo file.'
    : replaced === 1 ? '1 esercizio basato su questo file verrà sostituito con uno nuovo, preparato senza il file.'
    : `${replaced} esercizi basati su questo file verranno sostituiti con altri nuovi, preparati senza il file.`;
  const opened = open === 0 ? '' : open === 1 ? ' L’esercizio già aperto si completa sugli estratti già mostrati, usati anche per valutarlo: il file archiviato non viene riletto.'
    : ` Gli ${open} esercizi già aperti si completano sugli estratti già mostrati, usati anche per valutarli: il file archiviato non viene riletto.`;
  return `${replacement}${opened} Risposte ed evidenze già registrate restano nello storico; ripristinare il file non reintegra gli esercizi sostituiti.`;
};

export async function previewAttachmentArchive(pool: Pool, input: { accountId: string; projectId: string; attachmentId: string }) {
  const attachment = await pool.query<{ name: string; status: 'active' | 'archived' }>(
    `SELECT name, status FROM project_attachments WHERE id = $1 AND project_id = $2 AND account_id = $3 AND status <> 'deleted'`, [input.attachmentId, input.projectId, input.accountId]);
  const row = attachment.rows[0];
  if (!row) return null;
  const replacedExercises = await countItemsCitingAttachment(pool, input.projectId, input.attachmentId);
  const openExercises = await openExercisesCiting(pool, input.projectId, input.attachmentId);
  return { attachmentId: input.attachmentId, name: row.name, status: row.status, replacedExercises, openExercises, notice: noticeFor(replacedExercises, openExercises.length) };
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

/** The same value with the text of every excerpt or citation of an inactive source replaced by its placeholder; nothing else changes. */
export function withoutInactiveSourceContent<T>(value: T, inactive: ReadonlyMap<string, string>): T {
  if (inactive.size === 0) return value;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== 'object' || node === null) return node;
    const entries: Record<string, unknown> = Object.fromEntries(Object.entries(node).map(([key, child]) => [key, walk(child)]));
    const source = entries.source;
    const attachmentId = typeof source === 'object' && source !== null && 'attachmentId' in source && typeof source.attachmentId === 'string' ? source.attachmentId.toLowerCase() : null;
    const placeholder = attachmentId ? inactive.get(attachmentId) : undefined;
    return placeholder && typeof entries.content === 'string' ? { ...entries, content: placeholder } : entries;
  };
  return walk(value) as T;
}

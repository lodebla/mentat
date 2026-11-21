import type { Pool } from 'pg';
import { appendProjectEvent } from './assessment';
import { deleteUnreferencedContents, recordDeletion } from './targeted-erasure';

/**
 * Erasing an archived attachment for good (G16, spec §16.10 exception for attachments): once the restore window has run out, the copy, the
 * text and its search index entries, the summaries and the reads kept from the file go. The row stays as the record of the erasure (id, name,
 * dates, stable path); the deletion register records it so that the file does not come back with the data of a backup restored later. What
 * the learner did with the file stays: messages, answers, evidences, and the items (immutable) that quoted it, retired or shown.
 */

const DAY_MS = 86_400_000;

/** One attachment, in its own transaction under the project lock (a restore and an erasure never interleave). False when there was nothing to do: not archived any more, or not expired. */
async function eraseAttachment(pool: Pool, input: { projectId: string; attachmentId: string; now: Date; cutoff: Date }): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [input.projectId]);
    const row = (await client.query<{ account_id: string; name: string; logical_path: string; status: string; archived_at: Date | null }>(
      'SELECT account_id, name, logical_path, status, archived_at FROM project_attachments WHERE id = $1 AND project_id = $2 FOR UPDATE', [input.attachmentId, input.projectId])).rows[0];
    if (!row || row.status !== 'archived' || !row.archived_at || row.archived_at >= input.cutoff) {
      await client.query('ROLLBACK');
      return false;
    }
    await client.query("UPDATE project_attachments SET status = 'deleted', deleted_at = $2, digest = NULL, byte_size = 0 WHERE id = $1", [input.attachmentId, input.now]);
    // The copy (and with it the extracted text and the trigram index, which live in the content row), unless another file or snapshot of the account has the same bytes.
    await deleteUnreferencedContents(client, row.account_id);
    // Summaries that were made from the file, and the ones that extend them (a chat summary reaches the earlier ones through `based_on_id`).
    await client.query(
      `DELETE FROM context_summaries WHERE id IN (
         WITH RECURSIVE lineage AS (
           SELECT id FROM context_summaries WHERE project_id = $1 AND attachment_ids @> ARRAY[$2]::uuid[]
           UNION
           SELECT summary.id FROM context_summaries summary JOIN lineage ON summary.based_on_id = lineage.id)
         SELECT id FROM lineage)`, [input.projectId, input.attachmentId]);
    // Reads a Tutor turn kept for a retry may carry passages of the file.
    await client.query("UPDATE tutor_turns SET confirmed_reads = '[]'::jsonb WHERE project_id = $1 AND confirmed_reads::text LIKE $2", [input.projectId, `%${input.attachmentId}%`]);
    // The model outputs kept for diagnosis that carry passages of the file: those that name its id (an excerpt copied from it) and, within this project,
    // those of a read of its path (the result of a read tool is stored with the attempt).
    await client.query(
      `UPDATE provider_attempts a SET raw_output = NULL, partial_text = NULL, partial_text_at = NULL
       WHERE strpos(COALESCE(a.raw_output::text, '') || COALESCE(a.partial_text, ''), $1) > 0
          OR (strpos(COALESCE(a.raw_output::text, '') || COALESCE(a.partial_text, ''), $2) > 0
              AND (a.work_id IN (SELECT id FROM work_items WHERE project_id = $3) OR a.tutor_turn_id IN (SELECT id FROM tutor_turns WHERE project_id = $3)))`,
      [input.attachmentId, row.logical_path, input.projectId]);
    // The event comes before the register: the register rejects new events that name the erased object.
    await appendProjectEvent(client, {
      projectId: input.projectId, type: 'attachment_deleted', now: input.now, causedBy: null, refs: { attachmentId: input.attachmentId },
      data: { attachmentId: input.attachmentId, name: row.name, deletedAt: input.now.toISOString() },
    });
    await recordDeletion(client, 'attachment', input.attachmentId, input.now, null);
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** The worker's sweep: every attachment archived for longer than the window is erased. Idempotent: an erased attachment is not archived any more. */
export async function eraseExpiredAttachments(pool: Pool, input: { now: Date; restoreWindowDays: number }): Promise<{ erased: string[] }> {
  const cutoff = new Date(input.now.getTime() - input.restoreWindowDays * DAY_MS);
  const due = await pool.query<{ id: string; project_id: string }>("SELECT id, project_id FROM project_attachments WHERE status = 'archived' AND archived_at < $1 ORDER BY archived_at, id", [cutoff]);
  const erased: string[] = [];
  for (const row of due.rows) {
    if (await eraseAttachment(pool, { projectId: row.project_id, attachmentId: row.id, now: input.now, cutoff })) erased.push(row.id);
  }
  return { erased };
}

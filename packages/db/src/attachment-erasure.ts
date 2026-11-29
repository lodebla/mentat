import type { Pool } from 'pg';
import { appendProjectEvent } from './assessment';
import { withdrawAccountDataExports } from './data-exports';
import { deleteUnreferencedContents, lockAccountContents, recordDeletion } from './targeted-erasure';

/**
 * Erasing an archived attachment for good (G16, spec §16.10 exception for attachments): once the restore window has run out, the copy, the
 * text and its search index entries, the summaries and the reads kept from the file go. The row stays as the record of the erasure (id, name,
 * dates, stable path); the deletion register records it so that the file does not come back with the data of a backup restored later. What
 * the learner did with the file stays: messages, answers, evidences, and the items (immutable) that quoted it, retired or shown.
 */

const DAY_MS = 86_400_000;

/**
 * One attachment, in its own transaction under the project lock (a restore and an erasure never interleave). False when there was nothing
 * to do: not archived any more, or not expired. `cutoff: null` (F24, `mentat restore`): the register says the attachment was erased, so it
 * goes whatever its state in the restored dump, unless it is already deleted.
 */
async function eraseAttachment(pool: Pool, input: { projectId: string; attachmentId: string; now: Date; cutoff: Date | null }): Promise<boolean> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // The lock of the contents of the account comes first, before the project and before any row the erasures of the account also write (see lockAccountContents).
    const owner = await client.query<{ account_id: string }>('SELECT account_id FROM project_attachments WHERE id = $1 AND project_id = $2', [input.attachmentId, input.projectId]);
    if (!owner.rows[0]) {
      await client.query('ROLLBACK');
      return false;
    }
    await lockAccountContents(client, owner.rows[0].account_id);
    await client.query('SELECT 1 FROM projects WHERE id = $1 FOR UPDATE', [input.projectId]);
    const row = (await client.query<{ account_id: string; name: string; status: string; archived_at: Date | null }>(
      'SELECT account_id, name, status, archived_at FROM project_attachments WHERE id = $1 AND project_id = $2 FOR UPDATE', [input.attachmentId, input.projectId])).rows[0];
    const due = input.cutoff === null
      ? row?.status !== 'deleted'
      : row?.status === 'archived' && !!row.archived_at && row.archived_at < input.cutoff;
    if (!row || !due) {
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
    // What the attachment reached, found by where it came from and not by what the model wrote: the Tutor turns that read it and the preparations whose recorded provenance
    // offers, cites or records the read on demand of it (the attempts that hold the read are not kept for as long: retention and the sweep of another attachment clear them). A read is told by the attachment its result names in a `source` (a file read, each hit of a
    // search), never by the id appearing in text: a search for that id in another file leaves a label with it and no source. Collected before the kept reads are cleared.
    const turns = (await client.query<{ id: string }>(
      `SELECT id FROM tutor_turns WHERE project_id = $1
         AND jsonb_path_exists(confirmed_reads, '$[*].result.** ? (@.attachmentId == $id)', jsonb_build_object('id', $2::text))`, [input.projectId, input.attachmentId])).rows.map((turn) => turn.id);
    const preparations = (await client.query<{ work_id: string }>(
      `SELECT p.work_id FROM exercise_preparations p WHERE p.project_id = $1 AND (
         (p.provenance IS NOT NULL
           AND (p.provenance->'citedAttachmentIds' ? $2 OR p.provenance->'readAttachmentIds' ? $2
                OR p.provenance->'offeredPassages' @> jsonb_build_array(jsonb_build_object('attachmentId', $2::text)))))`,
      [input.projectId, input.attachmentId])).rows.map((preparation) => preparation.work_id);
    // Reads a Tutor turn kept for a retry may carry passages of the file.
    await client.query("UPDATE tutor_turns SET confirmed_reads = '[]'::jsonb WHERE id = ANY($1::uuid[])", [turns]);
    // The model outputs kept for diagnosis (a result of a read, a draft the Tutor withdrew, what a generator was offered) of those turns and preparations, and any
    // other that names the id (an excerpt copied from it).
    await client.query(
      `UPDATE provider_attempts SET raw_output = NULL, partial_text = NULL, partial_text_at = NULL, trace = NULL
       WHERE tutor_turn_id = ANY($1::uuid[]) OR exercise_preparation_work_id = ANY($2::uuid[])
          OR strpos(COALESCE(raw_output::text, '') || COALESCE(partial_text, '') || COALESCE(trace::text, ''), $3) > 0`,
      [turns, preparations, input.attachmentId]);
    // The event comes before the register: the register rejects new events that name the erased object.
    await appendProjectEvent(client, {
      projectId: input.projectId, type: 'attachment_deleted', now: input.now, causedBy: null, refs: { attachmentId: input.attachmentId },
      data: { attachmentId: input.attachmentId, name: row.name, deletedAt: input.now.toISOString() },
    });
    await recordDeletion(client, 'attachment', input.attachmentId, input.now, null);
    // A personal export made or being made before this erasure holds the file's bytes: no longer downloadable (F22).
    await withdrawAccountDataExports(client, row.account_id, input.now);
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

/** F24, `mentat restore`: an attachment the deletion register names is erased again in the restored data, if it is there and not yet deleted. */
export async function eraseRegisteredAttachment(pool: Pool, input: { attachmentId: string; now: Date }): Promise<boolean> {
  const row = (await pool.query<{ project_id: string }>('SELECT project_id FROM project_attachments WHERE id = $1', [input.attachmentId])).rows[0];
  return row ? eraseAttachment(pool, { projectId: row.project_id, attachmentId: input.attachmentId, now: input.now, cutoff: null }) : false;
}

import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { decideAttachments, type AttachmentDecision, type AttachmentLimits } from '@mentat/engine';

type Queryable = Pool | PoolClient;

export interface AttachmentFile { readonly name: string; readonly bytes: Uint8Array }

export interface ProjectAttachmentView {
  readonly attachmentId: string;
  readonly name: string;
  readonly logicalPath: string;
  readonly status: 'active' | 'archived' | 'deleted';
  readonly byteSize: number;
  readonly sentAt: string;
  readonly messageEntryId: string;
  readonly source?: { readonly sourceKind: 'attachment'; readonly attachmentId: string; readonly digest: string; readonly derivation: 'original' };
  readonly contentUrl?: string;
  readonly archivedAt?: string;
  readonly restorableUntil?: string;
  readonly deletedAt?: string;
}

/** Caller holds the project row lock, so concurrent messages see each other's active bytes and paths. */
export async function decideProjectAttachments(client: PoolClient, projectId: string, files: readonly AttachmentFile[], limits: AttachmentLimits): Promise<AttachmentDecision> {
  const project = await client.query<{ active_bytes: string; paths: string[] }>(
    `SELECT COALESCE(sum(byte_size) FILTER (WHERE status = 'active'), 0)::text AS active_bytes,
            COALESCE(array_agg(logical_path), '{}') AS paths
     FROM project_attachments WHERE project_id = $1`, [projectId]);
  const row = project.rows[0];
  return decideAttachments(files, { activeBytes: Number(row?.active_bytes ?? 0), takenPaths: row?.paths ?? [] }, limits);
}

/** Stores accepted originals in the shared content table (one copy per content, shared trigram index). */
export async function storeMessageAttachments(client: PoolClient, input: {
  readonly accountId: string; readonly projectId: string; readonly commandId: string; readonly messageEntryId: string; readonly now: Date;
  readonly attachments: Extract<AttachmentDecision, { kind: 'accepted' }>['attachments'];
}): Promise<string[]> {
  const ids: string[] = [];
  for (const [position, attachment] of input.attachments.entries()) {
    const digest = createHash('sha256').update(attachment.bytes).digest('hex');
    const bytes = Buffer.from(attachment.bytes.buffer, attachment.bytes.byteOffset, attachment.bytes.byteLength);
    await client.query(
      `INSERT INTO repository_contents (account_id, digest, byte_size, content, created_at)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (account_id, digest) DO NOTHING`,
      [input.accountId, digest, bytes.byteLength, bytes, input.now]);
    const id = randomUUID();
    await client.query(
      `INSERT INTO project_attachments (id, account_id, project_id, message_entry_id, command_id, position, name, logical_path, digest, byte_size, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [id, input.accountId, input.projectId, input.messageEntryId, input.commandId, position, attachment.name, attachment.logicalPath, digest, bytes.byteLength, input.now]);
    ids.push(id);
  }
  if (ids.length) await client.query('UPDATE projects SET first_attachment_at = COALESCE(first_attachment_at, $2) WHERE id = $1', [input.projectId, input.now]);
  return ids;
}

/** The «Allegati» view and the permanent fact; both are absent from snapshots of projects that never had attachments. */
export async function readProjectAttachments(client: Queryable, projectId: string, restoreWindowDays: number): Promise<{ attachments?: ProjectAttachmentView[]; hadAttachments?: true }> {
  const fact = await client.query<{ had: boolean }>('SELECT first_attachment_at IS NOT NULL AS had FROM projects WHERE id = $1', [projectId]);
  if (!fact.rows[0]?.had) return {};
  const rows = await client.query<{ id: string; name: string; logical_path: string; status: ProjectAttachmentView['status']; byte_size: number; sent_at: Date; message_entry_id: string; digest: string | null; archived_at: Date | null; deleted_at: Date | null }>(
    `SELECT id, name, logical_path, status, byte_size, sent_at, message_entry_id, digest, archived_at, deleted_at
     FROM project_attachments WHERE project_id = $1 ORDER BY sent_at, command_id, position`, [projectId]);
  return {
    hadAttachments: true,
    attachments: rows.rows.map((row) => ({
      attachmentId: row.id, name: row.name, logicalPath: row.logical_path, status: row.status, byteSize: row.byte_size,
      sentAt: row.sent_at.toISOString(), messageEntryId: row.message_entry_id,
      ...(row.digest ? { source: { sourceKind: 'attachment' as const, attachmentId: row.id, digest: row.digest, derivation: 'original' as const } } : {}),
      ...(row.status === 'deleted' && row.deleted_at ? { deletedAt: row.deleted_at.toISOString() } : {}),
      ...(row.status === 'archived' && row.archived_at ? { archivedAt: row.archived_at.toISOString(), restorableUntil: new Date(row.archived_at.getTime() + restoreWindowDays * 86_400_000).toISOString() } : {}),
      ...(row.status === 'deleted' ? {} : { contentUrl: `/api/projects/${projectId}/attachments/${row.id}/content` }),
    })),
  };
}

/** The exact original bytes, readable only by the owner while the attachment has not been deleted. */
export async function readAttachmentContent(pool: Pool, accountId: string, projectId: string, attachmentId: string): Promise<{ name: string; bytes: Buffer } | null> {
  const result = await pool.query<{ name: string; content: Buffer }>(
    `SELECT a.name, c.content FROM project_attachments a
     JOIN repository_contents c ON c.account_id = a.account_id AND c.digest = a.digest
     WHERE a.id = $1 AND a.project_id = $2 AND a.account_id = $3 AND a.status <> 'deleted'`, [attachmentId, projectId, accountId]);
  const row = result.rows[0];
  return row ? { name: row.name, bytes: row.content } : null;
}

import type { Pool } from 'pg';
import { attachmentPlaceholder } from '@mentat/engine';
import { inactiveSourcePlaceholders, latestUsableSummary, readEntryAttachments, withoutInactiveSourceContent, type StoredSummary } from '@mentat/db';

interface ContextEntry {
  readonly seq: number;
  readonly entryId: string;
  readonly interrupted?: boolean;
  readonly delivery?: string;
  readonly attachmentIds?: readonly string[];
  readonly citations?: unknown;
}

export interface TutorConversationContext {
  readonly conversation: Record<string, unknown>;
  readonly riassunto_conversazione?: string;
  readonly riassunto_chat?: string;
  readonly riassunto_continuita?: string;
}

/**
 * The conversation as the Tutor sees it: the log is untouched, but entries a compaction summary stands in for are left out,
 * queued and interrupted entries are not part of the context, and an attachment that is no longer active appears as its
 * placeholder («[allegato archiviato: nome]», «[allegato cancellato: nome]») instead of its ID. Nothing here is ever published.
 */
export async function tutorConversationContext(pool: Pool, input: { conversation: Record<string, unknown>; compaction: StoredSummary | null; continuity: StoredSummary | null; projectId: string; now: Date }): Promise<TutorConversationContext> {
  const covered = input.compaction?.coveredSeq ?? 0;
  const all: ContextEntry[] = Array.isArray(input.conversation.entries) ? input.conversation.entries : [];
  const kept = all.filter((entry) => !entry.interrupted && entry.delivery !== 'queued' && entry.seq > covered);
  const attachments = await readEntryAttachments(pool, kept.flatMap((entry) => entry.attachmentIds ? [entry.entryId] : []));
  // A passage cited before its source was archived stays readable in the chat, but is not handed to the model again.
  const inactive = await inactiveSourcePlaceholders(pool, input.projectId, kept.flatMap((entry) => 'citations' in entry ? [entry.citations] : []));
  const entries = kept.map(({ attachmentIds, ...rawEntry }) => {
    const entry = 'citations' in rawEntry ? { ...rawEntry, citations: withoutInactiveSourceContent(rawEntry.citations, inactive) } : rawEntry;
    if (!attachmentIds) return entry;
    const known = attachments.get(entry.entryId) ?? [];
    const placeholders = known.flatMap((attachment) => attachmentPlaceholder(attachment) ?? []);
    const active = known.filter((attachment) => attachment.status === 'active').map(({ attachmentId, name }) => ({ attachmentId, name }));
    return { ...entry, ...(active.length ? { attachments: active } : {}), ...(placeholders.length ? { attachmentPlaceholders: placeholders } : {}) };
  });
  const chat = await latestUsableSummary(pool, { projectId: input.projectId, kind: 'chat', sessionId: null, now: input.now });
  return {
    conversation: { ...input.conversation, entries },
    ...(input.compaction ? { riassunto_conversazione: input.compaction.text } : {}),
    ...(chat ? { riassunto_chat: chat.text } : {}),
    ...(input.continuity ? { riassunto_continuita: input.continuity.text } : {}),
  };
}

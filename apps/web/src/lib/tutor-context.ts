import type { Pool } from 'pg';
import { attachmentPlaceholder } from '@mentat/engine';
import { dataDate, inactiveSourcePlaceholders, latestUsableSummary, readEntryAttachments, withoutInactiveSourceContent, type StoredSummary } from '@mentat/db';

interface ContextEntry {
  readonly seq: number;
  readonly entryId: string;
  readonly interrupted?: boolean;
  readonly delivery?: string;
  readonly attachmentIds?: readonly string[];
  readonly artifacts?: readonly { readonly artifactVersion?: number; readonly dataSource?: { readonly retrievedAt: string } }[];
}

/** A chart whose data «Aggiorna dati» replaced is described by its new version: the Tutor also learns from when the data dates. */
function withDataUpdates(entry: Omit<ContextEntry, 'attachmentIds'>): Omit<ContextEntry, 'attachmentIds'> {
  if (!entry.artifacts?.some((artifact) => artifact.dataSource && (artifact.artifactVersion ?? 1) > 1)) return entry;
  return { ...entry, artifacts: entry.artifacts.map((artifact) => artifact.dataSource && (artifact.artifactVersion ?? 1) > 1
    ? { ...artifact, aggiornamento: `dati aggiornati il ${dataDate(new Date(artifact.dataSource.retrievedAt))}` } : artifact) };
}

export interface TutorConversationContext {
  readonly conversation: Record<string, unknown>;
  readonly riassunto_conversazione?: string;
  readonly riassunto_chat?: string;
  readonly riassunto_continuita?: string;
}

/**
 * A structured value the Tutor is about to receive, with the text of every excerpt or citation of an attachment that is no longer active replaced by its
 * placeholder. It walks the whole value, not a known field: citations also live inside blocks (`artifacts[].steps[].citations`), in the fact of an exercise
 * returning, in evidence items and in reads kept from an earlier attempt. The stored data is never changed; what the learner reads stays as it was.
 */
export async function withoutInactiveSources<T>(pool: Pool, projectId: string, value: T): Promise<T> {
  return withoutInactiveSourceContent(value, await inactiveSourcePlaceholders(pool, projectId, value));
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
  // A passage cited before its source was archived stays readable in the chat, but is not handed to the model again: wherever the entry carries it.
  const inactive = await inactiveSourcePlaceholders(pool, input.projectId, kept);
  const entries = kept.map(({ attachmentIds, ...rawEntry }) => {
    const entry = withDataUpdates(withoutInactiveSourceContent(rawEntry, inactive));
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

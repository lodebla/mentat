/**
 * Rules for the summaries that stand in for the conversation in model contexts (compaction, continuity, chat).
 * A summary only replaces entries in a context: the original log is never rewritten, and pending questions and
 * exercises always come from structured data, never from a summary.
 */

export type SummaryKind = 'compaction' | 'continuity' | 'chat';

export type SummaryAttachmentStatus = 'active' | 'archived' | 'deleted';

export interface SummaryAttachment {
  readonly attachmentId: string;
  readonly name: string;
  readonly status: SummaryAttachmentStatus;
}

export interface CompactionEntry {
  readonly entryId: string;
  readonly seq: number;
  readonly author: 'learner' | 'tutor';
  readonly action: string | null;
  /** The learner entry that answers this one, when this is a Tutor `ask`. */
  readonly answeredBy?: boolean;
}

/** The context placeholder of an attachment that is no longer active; an active one is shown by name and ID. */
export function attachmentPlaceholder(attachment: SummaryAttachment): string | null {
  if (attachment.status === 'archived') return `[allegato archiviato: ${attachment.name}]`;
  if (attachment.status === 'deleted') return `[allegato cancellato: ${attachment.name}]`;
  return null;
}

/**
 * Decides whether the entries not yet covered by a summary have outgrown the compaction threshold and which of the oldest
 * to fold into a new summary. The most recent half of the threshold always stays verbatim, and so does everything from the
 * oldest unanswered Tutor question onward: that question is pending activity, not history.
 */
export function planCompaction(uncovered: readonly CompactionEntry[], threshold: number): { readonly foldThrough: number; readonly foldCount: number } | null {
  if (!Number.isSafeInteger(threshold) || threshold < 2) throw new RangeError('The compaction threshold must be an integer of at least 2.');
  if (uncovered.length <= threshold) return null;
  const keep = Math.floor(threshold / 2);
  let foldable = uncovered.length - keep;
  const pending = uncovered.findIndex((entry) => entry.author === 'tutor' && entry.action === 'ask' && !entry.answeredBy);
  if (pending >= 0) foldable = Math.min(foldable, pending);
  if (foldable < 1) return null;
  return { foldThrough: uncovered[foldable - 1]!.seq, foldCount: foldable };
}

export interface RelevanceNote { readonly attachmentId: string; readonly relevance: string }

const CITATIONS_HEADING = '\n\nAllegati citati:\n';

/**
 * The stored text of a summary: the model's prose, then every attachment the summary depends on by name and ID with one line
 * on why it matters. Names come from the project, never from the model, and no passage of an attachment is ever copied.
 */
export function renderSummaryText(prose: string, dependencies: readonly SummaryAttachment[], notes: readonly RelevanceNote[]): string {
  const text = prose.trim();
  if (dependencies.length === 0) return text;
  const lines = dependencies.map((attachment) => {
    const note = notes.find((candidate) => candidate.attachmentId === attachment.attachmentId)?.relevance.replace(/\s+/g, ' ').trim();
    return `- «${attachment.name}» (ID ${attachment.attachmentId}): ${note || 'allegato nei messaggi riassunti'}`;
  });
  return `${text}${CITATIONS_HEADING}${lines.join('\n')}`;
}

/** The model's prose of a stored summary, without the citation lines the code appended (they are rebuilt on every summary). */
export function summaryProse(text: string): string {
  const index = text.indexOf(CITATIONS_HEADING);
  return index < 0 ? text : text.slice(0, index);
}

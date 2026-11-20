/** Rules of the conversation history the Tutor and the learner read: search excerpts and open questions. */

/** The words of a search query, lowercase: letters and digits only, so «Ricordo_Condiviso» is the two words the full-text index sees. */
export function searchTerms(query: string): string[] {
  return query.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 0);
}

/**
 * About `size` characters of a message, starting a little before the first query term it contains; a short message is returned
 * whole. A match the text only has in another inflected form (the index stems words) starts the excerpt at the beginning.
 */
export function historyExcerpt(text: string, terms: readonly string[], size: number): string {
  if (text.length <= size) return text;
  const lower = text.toLowerCase();
  const hits = terms.map((term) => lower.indexOf(term)).filter((index) => index >= 0);
  const first = hits.length > 0 ? Math.min(...hits) : 0;
  const start = Math.max(0, Math.min(first - Math.floor(size / 3), text.length - size));
  const end = Math.min(text.length, start + size);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export interface OpenAskEntry {
  readonly entryId: string;
  readonly seq: number;
  readonly author: 'learner' | 'tutor';
  readonly action: string | null;
  /** Some entry replies to this one. */
  readonly answered: boolean;
}

/**
 * The Tutor `ask` entries that are open questions: nobody answered them, and the conversation went past them, because a later
 * Tutor entry superseded them, the session was resumed after them, or the session is no longer the active one. The question the
 * learner is simply expected to answer next is not open; it is the current turn.
 */
export function openAsks(entries: readonly OpenAskEntry[], resumptionSeqs: readonly number[], sessionActive: boolean): string[] {
  return entries.filter((entry) => entry.author === 'tutor' && entry.action === 'ask' && !entry.answered
    && (!sessionActive || resumptionSeqs.some((seq) => seq > entry.seq) || entries.some((later) => later.seq > entry.seq && later.author === 'tutor'))).map((entry) => entry.entryId);
}

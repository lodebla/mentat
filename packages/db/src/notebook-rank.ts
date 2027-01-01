import type { NotebookPassage } from '@mentat/contract';

export type NotebookHit = NotebookPassage & { title: string; format?: string; text: string; markId?: string; note?: string; selectedEntryId?: string };

const STOPWORDS = new Set(`
a ad al allo ai agli all alla alle anche c che chi ci col come con cos cosa cui d da dal dallo dai dagli dall dalla dalle de dei del dello degli dell della delle di dove e ed gli ha hanno ho i il in l la le lo loro ma mi ne nel nello nei negli nell nella nelle no non o per perche piu po qual quale quali quando quanto questa queste questi questo quella quelle quelli quello se si sia sono su sul sullo sui sugli sull sulla sulle ti tra fra tu un una uno vi
about an and are as at be by can do does for from how i if is it its of on or that the this to was what when where which who why with
`.trim().split(/\s+/));

const FIELD_WEIGHT = { text: 1, title: 1.5, note: 1.2 } as const;
type Field = keyof typeof FIELD_WEIGHT;
const FIELDS = Object.keys(FIELD_WEIGHT) as Field[];

function words(value: string): string[] {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+[+#]*/gu) ?? [];
}

function stem(word: string): string {
  let end = word.length;
  if (end < 5) return word;
  while (end > 4 && 'aeiou'.includes(word[end - 1]!)) end -= 1;
  return word.slice(0, end);
}

function terms(value: string, keepStopwords: boolean): string[] {
  return words(value).filter((word) => keepStopwords || !STOPWORDS.has(word)).map(stem);
}

export function indexTerms(text: string): string[] {
  return words(text).map((word) => stem(word.replace(/[+#]+$/, '')));
}

const MAX_QUERY_TERMS = 24;

export function searchTerms(query: string): string[] {
  const all = words(query);
  const content = all.filter((word) => !STOPWORDS.has(word));
  return [...new Set((content.length ? content : all).map((word) => stem(word.replace(/[+#]+$/, ''))))].slice(0, MAX_QUERY_TERMS);
}

/** A match in a title can improve the ranking, but cannot select unrelated body text. */
export function matchingParagraphs(hit: NotebookHit, terms: readonly string[]): NotebookHit[] {
  const results: NotebookHit[] = [];
  for (const paragraph of hit.text.matchAll(/^(?![ \t]*$).+(?:\r?\n(?![ \t]*$).+)*/gm)) {
    const text = paragraph[0];
    if (!indexTerms(text).some((word) => terms.includes(word))) continue;
    const start = hit.start + paragraph.index;
    results.push(text === hit.text ? hit : { ...hit, text, start, end: start + text.length });
  }
  return results;
}

const READ_NOTE_CHARS = 650;
const NOTE_LEADING_CONTEXT = 200;

function noteExcerpt(note: string, query: string) {
  const wanted = searchTerms(query);
  let start = 0;
  for (const match of note.matchAll(/[\p{L}\p{N}\p{M}]+/gu)) {
    if (!indexTerms(match[0]).some((word) => wanted.includes(word))) continue;
    start = Math.max(0, match.index - NOTE_LEADING_CONTEXT);
    break;
  }
  let end = start + READ_NOTE_CHARS;
  if (/[\uDC00-\uDFFF]/.test(note[start]!)) start++;
  if (end < note.length && /[\uDC00-\uDFFF]/.test(note[end]!)) end--;
  return note.slice(start, end);
}

function positions(sequence: readonly string[]): Map<string, number[]> {
  const found = new Map<string, number[]>();
  sequence.forEach((term, index) => { const list = found.get(term); if (list) list.push(index); else found.set(term, [index]); });
  return found;
}

function containsPhrase(sequence: readonly string[], phrase: readonly string[]): boolean {
  for (let start = 0; start + phrase.length <= sequence.length; start += 1) {
    if (phrase.every((term, offset) => sequence[start + offset] === term)) return true;
  }
  return false;
}

function closeness(found: Map<string, number[]>, matched: readonly string[]): number {
  if (matched.length < 2) return 0;
  const events = matched.flatMap((term, which) => (found.get(term) ?? []).map((at) => ({ at, which }))).sort((a, b) => a.at - b.at);
  const seen = new Map<number, number>();
  let best = Infinity;
  let left = 0;
  for (const event of events) {
    seen.set(event.which, (seen.get(event.which) ?? 0) + 1);
    while (seen.size === matched.length) {
      const first = events[left]!;
      best = Math.min(best, event.at - first.at + 1);
      const count = seen.get(first.which)! - 1;
      if (count) seen.set(first.which, count); else seen.delete(first.which);
      left += 1;
    }
  }
  return Number.isFinite(best) ? matched.length / best : 0;
}

export function rankNotebook(hits: readonly NotebookHit[], query: string, limit: number): NotebookHit[] {
  const count = Math.floor(limit);
  if (!(count > 0) || hits.length === 0) return [];
  const content = terms(query, false);
  const keepStopwords = content.length === 0;
  const phrase = keepStopwords ? terms(query, true) : content;
  const unique = [...new Set(phrase)];
  if (unique.length === 0) return [];

  const documents = hits.map((hit) => {
    const sequences: Record<Field, string[]> = { text: terms(hit.text, keepStopwords), title: terms(hit.title, keepStopwords), note: terms(hit.note ?? '', keepStopwords) };
    const fields: Record<Field, Map<string, number[]>> = { text: positions(sequences.text), title: positions(sequences.title), note: positions(sequences.note) };
    return { hit, fields, sequences };
  });
  const averageLength = documents.reduce((sum, doc) => sum + doc.sequences.text.length, 0) / documents.length || 1;
  const rarity = new Map(unique.map((term) => {
    const frequency = documents.filter((doc) => FIELDS.some((field) => doc.fields[field].has(term))).length;
    return [term, Math.log(1 + (documents.length - frequency + 0.5) / (frequency + 0.5))];
  }));
  const totalRarity = unique.reduce((sum, term) => sum + rarity.get(term)!, 0);

  const scored = documents.flatMap((doc, index) => {
    const matched = unique.filter((term) => FIELDS.some((field) => doc.fields[field].has(term)));
    if (matched.length === 0) return [];
    const length = doc.sequences.text.length;
    let relevance = 0;
    for (const term of matched) {
      const frequency = doc.fields.text.get(term)?.length ?? 0;
      const saturated = (frequency * 2.2) / (frequency + 1.2 * (0.25 + 0.75 * (length / averageLength)));
      const elsewhere = (doc.fields.title.has(term) ? FIELD_WEIGHT.title : 0) + (doc.fields.note.has(term) ? FIELD_WEIGHT.note : 0);
      relevance += rarity.get(term)! * (saturated + elsewhere);
    }
    const coverage = matched.reduce((sum, term) => sum + rarity.get(term)!, 0) / totalRarity;
    const near = Math.max(...FIELDS.map((field) => closeness(doc.fields[field], matched.filter((term) => doc.fields[field].has(term)))));
    const whole = containsPhrase(doc.sequences.text, phrase) || containsPhrase(doc.sequences.note, phrase)
      ? 2 : containsPhrase(doc.sequences.title, phrase) ? 1 : 0;
    return [{ hit: doc.hit, index, whole, score: coverage * coverage * (relevance + near * totalRarity) }];
  });

  scored.sort((a, b) => b.whole - a.whole || b.score - a.score || a.index - b.index);
  const passage = (hit: NotebookHit) => `${hit.sourceId}:${hit.version}:${hit.start}:${hit.end}`;
  // Each note already carries its own source passage. Two different notes can disagree on the same words.
  const taken = new Set<string>();
  for (const { hit } of scored) if (hit.markId) taken.add(passage(hit));
  const ranked: NotebookHit[] = [];
  for (const { hit: match } of scored) {
    // One saved link can span many chunks. Cite its title once, but keep a personal note's own anchor.
    const hit = match.format === 'link' && !match.markId
      ? { ...match, start: 0, end: match.title.length, text: match.title }
      : match;
    const key = hit.markId ?? passage(hit);
    if (taken.has(key)) continue;
    taken.add(key);
    ranked.push(hit.note && hit.note.length > READ_NOTE_CHARS ? { ...hit, note: noteExcerpt(hit.note, query) } : hit);
    if (ranked.length === count) break;
  }
  return ranked;
}

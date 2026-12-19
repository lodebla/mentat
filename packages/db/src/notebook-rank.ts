import type { NotebookPassage } from '../../contract/src/notebook';

export type NotebookHit = NotebookPassage & { title: string; text: string; markId?: string; note?: string };

const STOPWORDS = new Set([
  'a', 'ad', 'agli', 'ai', 'al', 'alla', 'alle', 'allo', 'all', 'anche', 'c', 'che', 'chi', 'ci', 'come', 'con', 'cosa', 'cos',
  'd', 'da', 'dai', 'dal', 'dall', 'dalla', 'dalle', 'degli', 'dei', 'del', 'dell', 'della', 'delle', 'dello', 'di', 'dove',
  'e', 'ed', 'gli', 'ha', 'hanno', 'i', 'il', 'in', 'l', 'la', 'le', 'lo', 'ma', 'mi', 'ne', 'negli', 'nei', 'nel', 'nell',
  'nella', 'nelle', 'non', 'o', 'per', 'perche', 'piu', 'qual', 'quale', 'quali', 'quando', 'quanto', 'quel', 'quell',
  'quella', 'quello', 'questa', 'questo', 'si', 'sono', 'su', 'sui', 'sul', 'sull', 'sulla', 'sulle', 'ti', 'tra', 'fra',
  'un', 'una', 'uno', 'era', 'essere', 'sia', 'mio', 'mia', 'tuo', 'tua', 'suo', 'sua', 'loro', 'se', 'cioe',
  'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'does', 'for', 'from', 'how', 'is', 'it', 'of', 'on', 'or', 'the',
  'this', 'that', 'to', 'was', 'what', 'when', 'where', 'which', 'who', 'why', 'with',
]);

const FIELD_WEIGHT = { text: 1, note: 1, title: 0.8 } as const;
type Field = keyof typeof FIELD_WEIGHT;
const FIELDS = Object.keys(FIELD_WEIGHT) as Field[];
const PREFIX_MATCH = 0.6;

function words(value: string): string[] {
  return value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+[+#]*/gu) ?? [];
}

/** A light stem shared by Italian and English inflections: «algoritmi» and «algoritmo», «trees» and «tree». */
function stem(word: string): string {
  if (!/^\p{L}+$/u.test(word)) return word;
  const singular = word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
  const bare = singular.replace(/[aeiouy]+$/, '');
  return bare.length >= 3 ? bare : singular;
}

function match(term: string, word: string): number {
  if (word === term) return 1;
  return term.length >= 4 && word.startsWith(term) ? PREFIX_MATCH : 0;
}

interface Scored { hit: NotebookHit; index: number; phrase: number; coverage: number; detail: number }

/**
 * Orders passages already chosen by the local index for a learner's question. Lexical only: a passage whose text holds every
 * meaningful term of the question contiguous and in order comes first, then the share of terms it covers (rarer terms weigh
 * more), then how close together and how early the terms appear. Accents and case are ignored; a passage that matches no term
 * is left out. The same passage appears once, at its best place; the hits returned are the input objects.
 */
export function rankNotebook(hits: readonly NotebookHit[], query: string, limit: number): NotebookHit[] {
  const tokens = words(query);
  const meaningful = tokens.filter((token) => !STOPWORDS.has(token));
  const keepStopwords = meaningful.length === 0;
  const sequence = (keepStopwords ? tokens : meaningful).map(stem);
  const terms = [...new Set(sequence)];
  const most = Math.floor(limit);
  if (terms.length === 0 || !(most >= 1)) return [];

  const streams = hits.map((hit) => {
    const read = (value: string | undefined) => words(value ?? '').filter((word) => keepStopwords || !STOPWORDS.has(word)).map(stem);
    return { text: read(hit.text), note: read(hit.note), title: read(hit.title) } satisfies Record<Field, string[]>;
  });
  const best = streams.map((stream) => terms.map((term) => Math.max(...FIELDS.map((field) =>
    FIELD_WEIGHT[field] * Math.max(0, ...stream[field].map((word) => match(term, word)))))));
  const weights = terms.map((_, t) => {
    const found = best.filter((row) => row[t]! > 0).length;
    return Math.log(1 + (hits.length + 1) / (found + 1));
  });
  const total = weights.reduce((sum, weight) => sum + weight, 0);

  const scored: Scored[] = [];
  hits.forEach((hit, index) => {
    const row = best[index]!;
    if (!row.some((value) => value > 0)) return;
    const stream = streams[index]!;
    const coverage = row.reduce((sum, value, t) => sum + value * weights[t]!, 0) / total;
    const phrase = contains(stream.text, sequence) || contains(stream.note, sequence) ? 2 : contains(stream.title, sequence) ? 1 : 0;
    scored.push({ hit, index, phrase, coverage, detail: placement(stream.text, terms) });
  });
  scored.sort((a, b) => b.phrase - a.phrase || b.coverage - a.coverage || b.detail - a.detail || a.index - b.index);

  const seen = new Set<string>();
  const ranked: NotebookHit[] = [];
  for (const { hit } of scored) {
    const key = `${hit.sourceId}/${hit.version}/${hit.start}/${hit.end}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ranked.push(hit);
    if (ranked.length >= most) break;
  }
  return ranked;
}

function contains(stream: readonly string[], sequence: readonly string[]): boolean {
  for (let at = 0; at + sequence.length <= stream.length; at++) {
    if (sequence.every((term, offset) => match(term, stream[at + offset]!) > 0)) return true;
  }
  return false;
}

/** Between 0 and 1: the terms close together (smallest window holding all the matched ones), early in the text, repeated. */
function placement(stream: readonly string[], terms: readonly string[]): number {
  const positions = terms.map((term) => stream.flatMap((word, at) => (match(term, word) > 0 ? [at] : [])));
  const present = positions.filter((list) => list.length > 0);
  if (present.length === 0) return 0;
  const events = present.flatMap((list, t) => list.map((at) => ({ at, t }))).sort((a, b) => a.at - b.at);
  const inWindow = new Map<number, number>();
  let span = Infinity;
  let left = 0;
  for (const event of events) {
    inWindow.set(event.t, (inWindow.get(event.t) ?? 0) + 1);
    while (inWindow.size === present.length) {
      span = Math.min(span, event.at - events[left]!.at + 1);
      const leaving = events[left++]!;
      const count = inWindow.get(leaving.t)! - 1;
      if (count === 0) inWindow.delete(leaving.t); else inWindow.set(leaving.t, count);
    }
  }
  const proximity = present.length / span;
  const earliness = 1 - events[0]!.at / stream.length;
  const frequency = Math.min(1, events.length / (3 * present.length));
  return 0.5 * proximity + 0.3 * earliness + 0.2 * frequency;
}

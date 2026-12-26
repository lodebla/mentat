import type { Attempt, Path } from './verify-path';

export type Criterion = 'recall' | 'application' | 'alone';
export type Verdict = 'unknown' | 'yes' | 'no';
type Marks = Readonly<Record<Criterion, Verdict>>;
export type Extension = Readonly<Record<'teach' | 'edge', Verdict>>;
export type Review = 'empty' | 'duplicate' | Marks | null;
export type Evidence =
  | { readonly kind: 'single' | 'paired' | 'guided' | 'recent' | 'unavailable' | 'copied' | 'duplicate' | 'empty' }
  | { readonly kind: 'review' | 'confirmed'; readonly marks: Marks };

const meaningful = /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{Sm}]/u;

export function substantive(answer: string): boolean {
  return meaningful.test(answer) || meaningful.test(answer.normalize('NFKC'));
}

const wordsAndSymbols = /[\p{L}\p{M}\p{N}]+|(?<=\d)[.,:](?=\d)|['′](?=\()|[\p{S}*/%&#@\\()[\]{}_-]/u;
const factorial = /(?<=(?<![\p{L}\p{M}])\p{L}\p{M}*|[\p{N})])!+(?=\s*(?:$|[\p{Sm}*/%)\]}-]))/u;
const tokens = new RegExp(`${wordsAndSymbols.source}|!=|${factorial.source}`, 'gu');

// UnicodeData.txt 17.0, decomposition tags <super> and <sub>. NFKC alone makes x² equal to x2.
const raised = /[\u00AA\u00B2\u00B3\u00B9\u00BA\u02B0-\u02B8\u02E0-\u02E4\u10FC\u1D2C-\u1D2E\u1D30-\u1D3A\u1D3C-\u1D4D\u1D4F-\u1D61\u1D78\u1D9B-\u1DBF\u2070\u2071\u2074-\u207F\u2120\u2122\u2C7D\u2D6F\u3192-\u319F\uA69C\uA69D\uA770\uA7F1-\uA7F4\uA7F8\uA7F9\uAB5C-\uAB5F\uAB69\u{10781}-\u{10785}\u{10787}-\u{107B0}\u{107B2}-\u{107BA}\u{1E030}-\u{1E050}\u{1E06B}-\u{1E06D}\u{1F16A}-\u{1F16C}]/u;
const lowered = /[\u1D62-\u1D6A\u2080-\u208E\u2090-\u209C\u2C7C\u{1E051}-\u{1E06A}]/u;
const levels = new RegExp(`(${raised.source}(?:${raised.source}|\\p{M})*)|(${lowered.source}(?:${lowered.source}|\\p{M})*)`
  + `|(?:(?!${raised.source}|${lowered.source})[^])+`, 'gu');

const fold = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[\p{Pd}\u2212]/gu, '-');

export function canonical(answer: string) {
  const visible = answer.replace(/(?!\s)[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '')
    .replace(/[\u3378\u3379\u339F-\u33A6\u33A8\u33AF]/gu, (unit) => unit.normalize('NFKC').replace(/[23]$/, (power) => power === '2' ? '²' : '³'));
  if (!raised.test(visible) && !lowered.test(visible)) return fold(visible).match(tokens)?.join(' ');

  // Tokenize across levels so 3! keeps its operator even in n³!. Removed controls cannot collide with the level prefixes.
  let plain = '';
  let level = '';
  for (const [run, up, down] of visible.matchAll(levels)) {
    const text = fold(run);
    plain += text;
    level += (up ? '\u0001' : down ? '\u0002' : '\u0000').repeat(text.length);
  }
  const pieces: string[] = [];
  for (const { 0: token, index } of plain.matchAll(tokens)) {
    for (let from = 0, to = 1; to <= token.length; to++) {
      if (to < token.length && level[index + to] === level[index + from]) continue;
      pieces.push(level[index + from] + token.slice(from, to));
      from = to;
    }
  }
  return pieces.join(' ');
}

export function isPair(path: Path) {
  return path.pairedWith !== undefined;
}

export function reviewAnswers(path: Path): Pick<Extract<Path, { phase: 'compare' }>, 'review' | 'extra'> {
  const { current, pairedWith, copied } = path;
  const extra = path.phase === 'extend' ? { ...path.extra, marks: null } : undefined;
  if (!pairedWith || copied) return { review: null, extra };
  if (!substantive(current.answer)) return { review: 'empty', extra };
  const first = canonical(pairedWith.answer);
  const second = canonical(current.answer);
  if (first === second) return { review: 'duplicate', extra };
  const review: Marks = { recall: 'unknown', application: 'unknown', alone: 'unknown' };
  if (!extra || extra.copied || !substantive(extra.answer)) return { review, extra };
  const example = canonical(extra.answer);
  const marks: Extension | null = example === first || example === second ? null : { teach: 'unknown', edge: 'unknown' };
  return { review, extra: { ...extra, marks } };
}

export const prompted = ({ step }: Attempt) => step === 'recognize' || step === 'reconstruct';

export function evidence(path: Path): Evidence {
  if (path.phase === 'help') return { kind: 'guided' };
  if (path.copied) return { kind: 'copied' };
  if (path.phase === 'compare' && path.review) {
    if (typeof path.review === 'string') return { kind: path.review };
    const { recall, application, alone } = path.review;
    const confirmed = recall === 'yes' && application === 'yes' && alone === 'yes';
    return { kind: confirmed ? 'confirmed' : 'review', marks: path.review };
  }
  if (isPair(path)) return { kind: 'paired' };
  if (prompted(path.current) || path.previous.some(prompted)) return { kind: 'guided' };
  return { kind: path.entry === 'fresh' ? 'single' : path.entry };
}

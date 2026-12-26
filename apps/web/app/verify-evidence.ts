import type { Attempt, Path } from './verify-path';

export type Criterion = 'recall' | 'application' | 'alone';
export type Verdict = 'unknown' | 'yes' | 'no';
type Marks = Readonly<Record<Criterion, Verdict>>;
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

function canonical(answer: string) {
  const plain = answer.replace(/(?!\s)[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '')
    .normalize('NFKC').toLowerCase().replace(/[\p{Pd}\u2212]/gu, '-');
  return plain.match(tokens)?.join(' ');
}

export function isPair(path: Path) {
  return path.pairedWith !== undefined;
}

export function reviewPair({ pairedWith, current, copied }: Path): Review {
  if (!pairedWith || copied) return null;
  if (!substantive(current.answer)) return 'empty';
  if (canonical(current.answer) === canonical(pairedWith.answer)) return 'duplicate';
  return { recall: 'unknown', application: 'unknown', alone: 'unknown' };
}

const prompted = ({ step }: Attempt) => step === 'recognize' || step === 'reconstruct';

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

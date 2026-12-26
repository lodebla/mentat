import type { Attempt, Path } from './verify-path';

export type Criterion = 'recall' | 'application' | 'alone';
export type Verdict = 'unknown' | 'yes' | 'no';
type Marks = Readonly<Record<Criterion, Verdict>>;
export type Review = 'empty' | 'duplicate' | Marks | null;
export type Evidence =
  | { readonly kind: 'single' | 'paired' | 'guided' | 'recent' | 'unavailable' | 'copied' | 'duplicate' | 'empty' }
  | { readonly kind: 'review' | 'confirmed'; readonly marks: Marks };

export function substantive(answer: string): boolean {
  return /(?!\p{Default_Ignorable_Code_Point})[\p{L}\p{N}\p{Sm}]/u.test(answer);
}

const tokens = /[\p{L}\p{M}\p{N}]+|(?<=\d)[.,:](?=\d)|!(?==)|['′](?=\()|[\p{S}*/%&#@\\()[\]{}_-]/gu;

function canonical(answer: string) {
  const plain = answer.replace(/(?!\s)[\p{Default_Ignorable_Code_Point}\p{Cc}]/gu, '')
    .normalize('NFKC').toLowerCase().replace(/[\u2010-\u2013\u2212]/g, '-');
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

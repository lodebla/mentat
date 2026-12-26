import { reviewPair, substantive, type Criterion, type Review, type Verdict } from './verify-evidence';

export type Start = 'recognize' | 'recall' | 'apply';
export type Case = 'apply' | 'audit' | 'handover';
export type Step = Case | 'recognize' | 'reconstruct' | 'recall' | 'explain' | 'teach' | 'edge';
export type Cue = 'feature' | 'link' | 'order';
export type Move = 'more' | 'stuck' | 'other' | 'pair';
export type Entry = 'fresh' | 'recent' | 'unavailable';
type Written = Exclude<Step, 'recognize'>;
export type Attempt =
  | { readonly step: 'recognize'; readonly answer: '' | Cue }
  | { readonly step: Written; readonly answer: string };
type Trail = {
  readonly current: Attempt;
  readonly previous: readonly Attempt[];
  readonly entry: Entry;
  readonly pairedWith: Attempt | undefined;
  readonly copied: boolean;
};
export type Path = Trail & (
  | { readonly phase: 'question' | 'help' }
  | { readonly phase: 'compare'; readonly review: Review }
);
export type PathEvent =
  | { type: 'write'; step: Written; answer: string }
  | { type: 'pick'; answer: Cue }
  | { type: 'move'; from: Step; via: Move }
  | { type: 'compare' | 'help' | 'paste'; from: Step }
  | { type: 'assess'; criterion: Criterion; value: Verdict };

const alternatives: Record<Case, readonly [Case, Case]> = {
  apply: ['audit', 'handover'],
  audit: ['handover', 'apply'],
  handover: ['apply', 'audit'],
};

const fromBlank = ['recognize', 'reconstruct'] as const;
const fromPartial = ['reconstruct', 'recognize'] as const;
const whenStuck: Record<Step, readonly Step[]> = {
  recognize: ['reconstruct'],
  reconstruct: ['recognize'],
  recall: fromBlank,
  explain: fromPartial,
  apply: fromBlank,
  audit: fromBlank,
  handover: fromBlank,
  teach: ['explain', 'reconstruct', 'recognize'],
  edge: fromPartial,
};

function isCase(step: Step): step is Case {
  return Object.hasOwn(alternatives, step);
}

export function nextCase(path: Path): Case | undefined {
  if (isCase(path.current.step)) return alternatives[path.current.step][0];
  for (let i = path.previous.length - 1; i >= 0; i--) {
    const { step } = path.previous[i]!;
    if (isCase(step)) return alternatives[step][0];
  }
  return undefined;
}

function further(step: Step, firstCase: Case): Step | undefined {
  switch (step) {
    case 'recognize': return 'reconstruct';
    case 'reconstruct':
    case 'recall': return 'explain';
    case 'explain': return firstCase;
    case 'apply':
    case 'audit':
    case 'handover': return 'teach';
    case 'teach': return 'edge';
    case 'edge': return undefined;
  }
}

export function begin(start: Start, firstCase: Case, entry: Entry = 'fresh'): Path {
  return {
    phase: 'question', current: { step: start === 'apply' ? firstCase : start, answer: '' }, previous: [],
    entry, pairedWith: undefined, copied: false,
  };
}

function pairWith({ current, previous, entry, copied }: Path, firstCase: Case): Step | undefined {
  if (entry !== 'fresh' || copied || (current.step !== 'recall' && !isCase(current.step))) return undefined;
  if (!substantive(current.answer)) return undefined;
  if (!previous.every(({ step, answer }) => isCase(step) && !substantive(answer))) return undefined;
  return current.step === 'recall' ? firstCase : 'recall';
}

export function destination(path: Path, via: Move, firstCase: Case): Step | undefined {
  if (path.phase !== 'question') return undefined;
  const { step, answer } = path.current;
  if (path.pairedWith && (via !== 'other' || substantive(answer))) return undefined;
  const fresh = (target: Step) => path.previous.every((attempt) => attempt.step !== target);
  switch (via) {
    case 'more': {
      if (!answer.trim()) return undefined;
      const target = further(step, firstCase);
      if (!target || fresh(target)) return target;
      if (isCase(step)) return undefined;
      const retry = nextCase(path);
      return retry && fresh(retry) ? retry : undefined;
    }
    case 'other': return isCase(step) ? alternatives[step].find(fresh) : undefined;
    case 'pair': return pairWith(path, firstCase);
    case 'stuck': {
      const partial = (step === 'recall' || isCase(step)) && answer.trim();
      return (partial ? fromPartial : whenStuck[step]).find(fresh);
    }
  }
}

export function advance(path: Path, event: PathEvent, firstCase: Case): Path {
  if (event.type === 'assess') {
    if (path.phase !== 'compare' || !path.review || typeof path.review === 'string') return path;
    if (path.review[event.criterion] === event.value) return path;
    return { ...path, review: { ...path.review, [event.criterion]: event.value } };
  }
  if (path.phase !== 'question') return path;
  const { current } = path;
  switch (event.type) {
    case 'write':
      if (current.step !== event.step || current.answer === event.answer) return path;
      return { ...path, current: { step: event.step, answer: event.answer } };
    case 'pick':
      if (current.step !== 'recognize' || current.answer === event.answer) return path;
      return { ...path, current: { step: 'recognize', answer: event.answer } };
    case 'move': {
      if (event.from !== current.step) return path;
      const next = destination(path, event.via, firstCase);
      if (next === undefined) return path;
      const pairedWith = event.via === 'pair' ? current : path.pairedWith;
      return { ...path, current: { step: next, answer: '' }, previous: [...path.previous, current], pairedWith };
    }
    case 'paste':
      return event.from === current.step && !path.copied ? { ...path, copied: true } : path;
    case 'compare':
      return event.from === current.step && current.answer.trim() ? { ...path, phase: 'compare', review: reviewPair(path) } : path;
    case 'help':
      return event.from === current.step ? { ...path, phase: 'help', pairedWith: undefined } : path;
  }
}

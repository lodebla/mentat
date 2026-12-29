import { reviewAnswers, substantive, type Criterion, type Extension, type Review, type Verdict } from './verify-evidence';
import { earlierChecks, type Earlier, type Skill } from './verify-profile';
import { singleCriterion } from './verify-report';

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
  readonly completed: readonly Step[];
  readonly entry: Entry;
  readonly pairedWith: Attempt | undefined;
  readonly copied: boolean;
};
type Extra = { readonly answer: string; readonly copied: boolean };
export type Path = Trail & (
  | { readonly phase: 'question' }
  | { readonly phase: 'help' }
  | { readonly phase: 'extend'; readonly extra: Extra }
  | {
    readonly phase: 'compare'; readonly review: Review; readonly self: Verdict;
    readonly earlier: Earlier; readonly guide: Verdict | null;
    readonly extra: (Extra & { readonly marks: Extension | null }) | undefined;
    readonly practice: Skill | null; readonly notes: Readonly<Partial<Record<Skill, string>>>;
  }
);
export type PathEvent =
  | { type: 'write'; step: Written; answer: string }
  | { type: 'pick'; answer: Cue }
  | { type: 'move'; from: Step; via: Move }
  | { type: 'compare' | 'help' | 'paste' | 'extend'; from: Step }
  | { type: 'assess'; criterion: Criterion; value: Verdict }
  | { type: 'self'; value: Verdict }
  | { type: 'assessPrevious'; step: Step; value: Verdict }
  | { type: 'assessGuide'; value: Verdict }
  | { type: 'writeExtra'; answer: string }
  | { type: 'pasteExtra' | 'finishExtra' }
  | { type: 'practice'; skill: Skill | null }
  | { type: 'note'; skill: Skill; text: string }
  | { type: 'assessExtra'; criterion: keyof Extension; value: Verdict };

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
    entry, pairedWith: undefined, copied: false, completed: [],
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

export function canExtend(path: Path): boolean {
  return path.phase === 'question' && !!path.pairedWith && !path.copied && substantive(path.current.answer);
}

function compare(path: Path): Path {
  return { ...path, phase: 'compare', self: 'unknown', earlier: earlierChecks(path), guide: null,
    practice: null, notes: {}, ...reviewAnswers(path) };
}

function ask(path: Extract<Path, { phase: 'question' }>, event: PathEvent, firstCase: Case): Path {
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
      const completed = event.via === 'more' ? [...path.completed, current.step] : path.completed;
      return { ...path, current: { step: next, answer: '' }, previous: [...path.previous, current], pairedWith, completed };
    }
    case 'paste':
      return event.from === current.step && !path.copied ? { ...path, copied: true } : path;
    case 'compare':
      return event.from === current.step && current.answer.trim() ? compare(path) : path;
    case 'help':
      return event.from === current.step ? { ...path, phase: 'help', pairedWith: undefined } : path;
    case 'extend':
      return event.from === current.step && canExtend(path) ? { ...path, phase: 'extend', extra: { answer: '', copied: false } } : path;
    default: return path;
  }
}

function extend(path: Extract<Path, { phase: 'extend' }>, event: PathEvent): Path {
  const { extra } = path;
  switch (event.type) {
    case 'writeExtra': return extra.answer === event.answer ? path : { ...path, extra: { ...extra, answer: event.answer } };
    case 'pasteExtra': return extra.copied ? path : { ...path, extra: { ...extra, copied: true } };
    case 'finishExtra': return compare(path);
    default: return path;
  }
}

function judge(path: Extract<Path, { phase: 'compare' }>, event: PathEvent): Path {
  const { review, extra } = path;
  switch (event.type) {
    case 'practice':
      return path.practice === event.skill ? path : { ...path, practice: event.skill };
    case 'note':
      if (event.skill !== path.practice || event.text === path.notes[event.skill]) return path;
      return { ...path, notes: { ...path.notes, [event.skill]: event.text } };
    case 'assess':
      if (!review || typeof review === 'string' || review[event.criterion] === event.value) return path;
      return { ...path, review: { ...review, [event.criterion]: event.value } };
    case 'assessExtra':
      if (!extra?.marks || extra.marks[event.criterion] === event.value) return path;
      return { ...path, extra: { ...extra, marks: { ...extra.marks, [event.criterion]: event.value } } };
    case 'assessPrevious': {
      const check = path.earlier[event.step];
      if (!check || check.value === event.value) return path;
      return { ...path, earlier: { ...path.earlier, [event.step]: { ...check, value: event.value } } };
    }
    case 'assessGuide':
      return path.guide === null || path.guide === event.value ? path : { ...path, guide: event.value };
    case 'self': {
      if (path.self === event.value) return path;
      const check = singleCriterion(path);
      if (!check) return path;
      const guide = check === 'guided' && event.value === 'yes' ? 'unknown' : null;
      return { ...path, self: event.value, guide };
    }
    default: return path;
  }
}

export function advance(path: Path, event: PathEvent, firstCase: Case): Path {
  switch (path.phase) {
    case 'question': return ask(path, event, firstCase);
    case 'extend': return extend(path, event);
    case 'compare': return judge(path, event);
    case 'help': return path;
  }
}

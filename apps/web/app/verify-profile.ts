import { canonical, evidence, prompted, substantive, type Verdict } from './verify-evidence';
import type { Case, Path, Step } from './verify-path';
import { checks, singleCriterion } from './verify-report';

type Task = Exclude<Step, 'reconstruct' | 'edge'>;
export type Skill = Exclude<Task, Case> | 'application';
type Judgment = { readonly value: Verdict; readonly guided: boolean };
export type Earlier = Readonly<Partial<Record<Step, Judgment>>>;
export type Profile = {
  readonly [K in Skill]: (Judgment & { readonly step: K extends 'application' ? Case : K }) | null;
};

const notation = (text: string) => text.normalize('NFKC').match(/`[^`\n]+`|[\p{L}\p{M}\p{N}]+/gu) ?? [];

// Only the profile distinguishes literal code and reversed contrasts such as "p after, P before".
function distinctNotation(first: string, second: string) {
  if (first === second) return false;
  const other = notation(second);
  const changes = new Map<string, string>();
  return notation(first).some((word, i) => {
    const replacement = other[i];
    if (!replacement || word === replacement || word.toLowerCase() !== replacement.toLowerCase()) return false;
    if (word.startsWith('`') || changes.get(replacement) === word) return true;
    changes.set(word, replacement);
    return false;
  });
}

export function earlierChecks({ previous, completed, current, entry, pairedWith, copied }: Path): Earlier {
  if (!completed.length || entry !== 'fresh' || pairedWith || copied) return {};
  const earlier: Partial<Record<Step, Judgment>> = {};
  const taken = new Set<Skill>();
  const texts: { key: ReturnType<typeof canonical>; answer: string }[] = [];
  const firstHint = previous.findIndex(prompted);
  for (let i = previous.length; i >= 0; i--) {
    const { step, answer } = previous[i] ?? current;
    if (i < previous.length && !completed.includes(step)) continue;
    const skill = checks[step];
    if (skill === 'follow' || skill === 'edge' || taken.has(skill) || !substantive(answer)) continue;
    taken.add(skill);
    if (step !== 'recognize') {
      const text = canonical(answer);
      if (texts.some((other) => other.key === text && !distinctNotation(other.answer, answer))) continue;
      texts.push({ key: text, answer });
    }
    if (i < previous.length) earlier[step] = { value: 'unknown', guided: firstHint !== -1 && firstHint <= i };
  }
  return earlier;
}

export function profile(path: Path): Profile | null {
  if (path.phase !== 'compare') return null;
  const { current, earlier, pairedWith, review, extra, self } = path;
  const single = singleCriterion(path) !== null;
  function row<S extends Task>(step: S) {
    if (review && typeof review === 'object') {
      if (step === 'teach' && extra?.marks) return { step, value: extra.marks.teach, guided: false };
      if (step !== current.step && step !== pairedWith?.step) return null;
      return { step, value: step === 'recall' ? review.recall : review.application, guided: false };
    }
    if (single && step === current.step) return { step, value: self, guided: evidence(path).kind === 'guided' };
    const check = earlier[step];
    return check ? { step, ...check } : null;
  }
  return {
    recognize: row('recognize'), recall: row('recall'), explain: row('explain'),
    application: row('apply') ?? row('audit') ?? row('handover'), teach: row('teach'),
  };
}

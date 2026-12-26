import { evidence, substantive, type Evidence, type Extension, type Verdict } from './verify-evidence';
import type { Path, Step } from './verify-path';

export type Check = 'recognize' | 'follow' | 'explain' | 'guided' | 'recall' | 'application' | 'teach' | 'edge';
export type Report =
  | { readonly kind: 'unmeasured'; readonly level: null; readonly strength: null; readonly gap: 'source' | 'retry' }
  | { readonly kind: 'provisional'; readonly level: 0 | 1 | 2 | 3 | null; readonly strength: Check | null; readonly gap: Check | 'alone' }
  | { readonly kind: 'confirmed'; readonly level: 4; readonly strength: 'pair'; readonly gap: 'teach' | 'edge' }
  | { readonly kind: 'confirmed'; readonly level: 5; readonly strength: 'teachAndEdge'; readonly gap: 'later' };

export const checks = {
  recognize: 'recognize',
  reconstruct: 'follow',
  explain: 'explain',
  recall: 'recall',
  apply: 'application',
  audit: 'application',
  handover: 'application',
  teach: 'teach',
  edge: 'edge',
} as const satisfies Record<Step, Check>;

const outcomes: Record<Check, { readonly yes: 1 | 2 | 3 | null; readonly next: Check | 'alone'; readonly no: 0 | null }> = {
  recognize: { yes: 1, next: 'follow', no: 0 },
  follow: { yes: 2, next: 'application', no: null },
  explain: { yes: 2, next: 'application', no: null },
  guided: { yes: 3, next: 'alone', no: null },
  recall: { yes: null, next: 'application', no: null },
  application: { yes: null, next: 'recall', no: null },
  teach: { yes: null, next: 'edge', no: null },
  edge: { yes: null, next: 'teach', no: null },
};

const source = { kind: 'unmeasured', level: null, strength: null, gap: 'source' } as const;
const retry = { kind: 'unmeasured', level: null, strength: null, gap: 'retry' } as const;

export function singleCriterion(path: Path): Check | null {
  if (path.phase !== 'compare' || path.entry !== 'fresh') return null;
  const { kind } = evidence(path);
  if ((kind !== 'single' && kind !== 'guided') || !substantive(path.current.answer)) return null;
  const check = checks[path.current.step];
  return check === 'application' && kind === 'guided' ? 'guided' : check;
}

function single(check: Check, verdict: Exclude<Verdict, 'unknown'>): Report {
  const { yes, next, no } = outcomes[check];
  return verdict === 'yes'
    ? { kind: 'provisional', level: yes, strength: check, gap: next }
    : { kind: 'provisional', level: no, strength: null, gap: check };
}

function pairResult({ kind, marks }: Extract<Evidence, { kind: 'review' | 'confirmed' }>, extra: Extension | null): Report {
  if (kind === 'confirmed') {
    if (extra?.teach === 'yes' && extra.edge === 'yes') return { kind: 'confirmed', level: 5, strength: 'teachAndEdge', gap: 'later' };
    return { kind: 'confirmed', level: 4, strength: 'pair', gap: extra?.teach === 'yes' ? 'edge' : 'teach' };
  }
  const { recall, application } = marks;
  if (recall === 'unknown' && application === 'unknown') return source;
  const strength = application === 'yes' ? 'application' : recall === 'yes' ? 'recall' : null;
  const gap = recall === 'no' ? 'recall' : application === 'no' ? 'application'
    : recall === 'unknown' ? 'recall' : application === 'unknown' ? 'application' : 'alone';
  return { kind: 'provisional', level: null, strength, gap };
}

export function report(path: Path): Report | null {
  if (path.phase !== 'compare') return null;
  const proof = evidence(path);
  if (proof.kind === 'review' || proof.kind === 'confirmed') return pairResult(proof, path.extra?.marks ?? null);
  const check = singleCriterion(path);
  if (check === null) return retry;
  if (check === 'guided' && path.self === 'yes' && path.guide !== 'yes') {
    return { kind: 'provisional', level: null, strength: 'application', gap: 'alone' };
  }
  return path.self === 'unknown' ? source : single(check, path.self);
}

import { expect, it } from 'vitest';
import { evidence, type Criterion, type Extension, type Verdict } from './verify-evidence';
import { advance, begin, canExtend, type Path, type PathEvent, type Step } from './verify-path';
import { report, singleCriterion, type Check, type Report } from './verify-report';

const run = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, 'apply'), path);
const write = (step: Exclude<Step, 'recognize'>, answer: string): PathEvent => ({ type: 'write', step, answer });
const move = (from: Step, via: 'more' | 'stuck' | 'other' | 'pair'): PathEvent => ({ type: 'move', from, via });
const compare = (from: Step): PathEvent => ({ type: 'compare', from });
const self = (value: Verdict): PathEvent => ({ type: 'self', value });
const assess = (criterion: Criterion, value: Verdict): PathEvent =>
  ({ type: 'assess', criterion, value });
const extra = (criterion: keyof Extension, value: Verdict): PathEvent => ({ type: 'assessExtra', criterion, value });
const allYes = [assess('recall', 'yes'), assess('application', 'yes'), assess('alone', 'yes')];

const source: Report = { kind: 'unmeasured', level: null, strength: null, gap: 'source' };
const retry: Report = { kind: 'unmeasured', level: null, strength: null, gap: 'retry' };

const first = 'Il margine è ricavi meno costi variabili';
const second = 'Con metà risorse controllo se il costo variabile resta sotto il ricavo per unità';
const paired = run(begin('recall', 'apply'), write('recall', first), move('recall', 'pair'));
const typed = run(paired, write('apply', second));
const extended = run(typed, { type: 'extend', from: 'apply' });

const recognized = run(begin('recognize', 'apply'), { type: 'pick', answer: 'order' });
const traced = run(recognized, move('recognize', 'more'), write('reconstruct', 'un passaggio'));
const explained = run(traced, move('reconstruct', 'more'), write('explain', 'una relazione'));
const recalled = run(begin('recall', 'apply'), write('recall', first));
const taught = run(recalled, move('recall', 'more'), write('explain', 'un dettaglio'), move('explain', 'more'),
  write('apply', 'una scelta'), move('apply', 'more'), write('teach', 'un esempio per la collega'));

it.each<[string, Path, Step, Check, Report, Report]>([
  ['recognition', recognized, 'recognize', 'recognize',
    { kind: 'provisional', level: 1, strength: 'recognize', gap: 'follow' },
    { kind: 'provisional', level: 0, strength: null, gap: 'recognize' }],
  ['a trace', traced, 'reconstruct', 'follow',
    { kind: 'provisional', level: 2, strength: 'follow', gap: 'application' },
    { kind: 'provisional', level: null, strength: null, gap: 'follow' }],
  ['an explanation', run(recalled, move('recall', 'more'), write('explain', 'un dettaglio')), 'explain', 'explain',
    { kind: 'provisional', level: 2, strength: 'explain', gap: 'application' },
    { kind: 'provisional', level: null, strength: null, gap: 'explain' }],
  ['a case after options and a trace', run(explained, move('explain', 'more'), write('apply', 'una scelta')), 'apply', 'guided',
    { kind: 'provisional', level: null, strength: 'application', gap: 'alone' },
    { kind: 'provisional', level: null, strength: null, gap: 'guided' }],
  ['free recall', recalled, 'recall', 'recall',
    { kind: 'provisional', level: null, strength: 'recall', gap: 'application' },
    { kind: 'provisional', level: null, strength: null, gap: 'recall' }],
  ['an unguided case', run(begin('apply', 'apply'), write('apply', 'una scelta')), 'apply', 'application',
    { kind: 'provisional', level: null, strength: 'application', gap: 'recall' },
    { kind: 'provisional', level: null, strength: null, gap: 'application' }],
  ['teaching', taught, 'teach', 'teach',
    { kind: 'provisional', level: null, strength: 'teach', gap: 'edge' },
    { kind: 'provisional', level: null, strength: null, gap: 'teach' }],
  ['an edge case', run(taught, move('teach', 'more'), write('edge', 'cambio una condizione')), 'edge', 'edge',
    { kind: 'provisional', level: null, strength: 'edge', gap: 'teach' },
    { kind: 'provisional', level: null, strength: null, gap: 'edge' }],
])('reports %s by its own check, provisionally, and forgets it when withdrawn', (_, open, step, check, yes, no) => {
  expect(report(open)).toBeNull();
  expect(run(open, self('yes'))).toBe(open);
  const closed = run(open, compare(step));
  expect(singleCriterion(closed)).toBe(check);
  expect(report(closed)).toEqual(source);
  const passed = run(closed, self('yes'));
  expect(report(passed)).toEqual(yes);
  expect(run(passed, self('yes'))).toBe(passed);
  expect(report(run(passed, self('no')))).toEqual(no);
  expect(report(run(passed, self('no'), self('unknown')))).toEqual(source);
});

it('requires a separate judgment that the trace helped, and never restores it after a withdrawal', () => {
  const helped: PathEvent = { type: 'assessGuide', value: 'yes' };
  const closed = run(explained, move('explain', 'more'), write('apply', 'una scelta'), compare('apply'));
  expect(run(closed, helped)).toBe(closed);
  const applied = run(closed, self('yes'));
  const guided = run(applied, helped);
  expect(report(guided)).toEqual({ kind: 'provisional', level: 3, strength: 'guided', gap: 'alone' });
  expect(run(guided, helped, self('yes'))).toBe(guided);
  expect(report(run(guided, { type: 'assessGuide', value: 'no' }))).toEqual(report(applied));
  expect(report(run(guided, self('unknown'), self('yes')))).toEqual(report(applied));
  const unprompted = run(recalled, compare('recall'), self('yes'));
  expect(run(unprompted, helped)).toBe(unprompted);
});

it('judges only the last task, never a skipped draft or practice', () => {
  const skipped = run(recalled, move('recall', 'more'), write('explain', 'un dettaglio'), compare('explain'));
  expect(singleCriterion(skipped)).toBe('explain');
  const practice = run(recalled, { type: 'help', from: 'recall' });
  expect(report(practice)).toBeNull();
  expect(run(practice, self('yes'))).toBe(practice);
});

it.each<[string, Path, Step]>([
  ['a recent cue even after options', run(begin('recognize', 'apply', 'recent'), { type: 'pick', answer: 'order' }), 'recognize'],
  ['a recent cue after a trace', run(begin('recognize', 'apply', 'recent'), { type: 'pick', answer: 'link' }, move('recognize', 'more'),
    write('reconstruct', 'un passaggio')), 'reconstruct'],
  ['unavailable storage after options', run(begin('recognize', 'apply', 'unavailable'), { type: 'pick', answer: 'link' }), 'recognize'],
  ['an unavailable record', run(begin('recall', 'apply', 'unavailable'), write('recall', first)), 'recall'],
  ['a pasted answer', run(begin('recall', 'apply'), { type: 'paste', from: 'recall' }, write('recall', first)), 'recall'],
  ['punctuation only', run(begin('recall', 'apply'), write('recall', '?! …')), 'recall'],
])('asks for a retry and accepts no judgment after %s', (_, open, step) => {
  const closed = run(open, compare(step));
  expect(closed.phase).toBe('compare');
  expect(singleCriterion(closed)).toBeNull();
  expect(run(closed, self('yes'), self('no'))).toBe(closed);
  expect(report(closed)).toEqual(retry);
});

it('keeps a pair unmeasured until a content check, without a number before confirmation', () => {
  const review = run(typed, compare('apply'));
  expect(singleCriterion(review)).toBeNull();
  expect(run(review, self('yes'))).toBe(review);
  expect(report(review)).toEqual(source);
  expect(report(run(review, assess('alone', 'yes')))).toEqual(source);
  expect(report(run(review, assess('recall', 'yes')))).toEqual({ kind: 'provisional', level: null, strength: 'recall', gap: 'application' });
  expect(report(run(review, assess('application', 'no'))))
    .toEqual({ kind: 'provisional', level: null, strength: null, gap: 'application' });
  expect(report(run(review, assess('recall', 'no'), assess('application', 'yes'))))
    .toEqual({ kind: 'provisional', level: null, strength: 'application', gap: 'recall' });
  expect(report(run(review, assess('recall', 'yes'), assess('application', 'yes'), assess('alone', 'no'))))
    .toEqual({ kind: 'provisional', level: null, strength: 'application', gap: 'alone' });
  const confirmed = run(review, ...allYes);
  expect(report(confirmed)).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'teach' });
  expect(report(run(confirmed, assess('recall', 'unknown')))).toMatchObject({ kind: 'provisional', level: null });
  expect(report(run(review, assess('application', 'no'), assess('recall', 'no')))).toMatchObject({ gap: 'recall', strength: null });
  expect(report(run(review, assess('application', 'no'), assess('recall', 'yes')))).toMatchObject({ gap: 'application', strength: 'recall' });
});

it.each([
  ['a duplicate', 'IL MARGINE È RICAVI MENO COSTI VARIABILI.'], ['an empty answer', '… ?!'],
])('asks for a retry after %s in a pair', (_, answer) => {
  const closed = run(paired, write('apply', answer), compare('apply'));
  expect(report(run(closed, ...allYes, self('yes')))).toEqual(retry);
});

it('opens one extra text only from a meaningful, unpasted second answer and hides both texts meanwhile', () => {
  expect(canExtend(recalled)).toBe(false);
  expect(canExtend(paired)).toBe(false);
  expect(canExtend(run(paired, write('apply', '… ?!')))).toBe(false);
  const pasted = run(paired, { type: 'paste', from: 'apply' }, write('apply', second));
  expect(canExtend(pasted)).toBe(false);
  expect(run(pasted, { type: 'extend', from: 'apply' })).toBe(pasted);
  expect(canExtend(typed)).toBe(true);
  expect(run(typed, { type: 'extend', from: 'recall' })).toBe(typed);
  expect(extended).toMatchObject({ phase: 'extend', extra: { answer: '', copied: false } });
  expect(extended.current.answer).toBe(second);
  expect(extended.pairedWith?.answer).toBe(first);
  expect(canExtend(extended)).toBe(false);
  expect(report(extended)).toBeNull();
  const same = run(paired, write('apply', first.toUpperCase()));
  expect(canExtend(same)).toBe(true);
  const duplicate = run(same, { type: 'extend', from: 'apply' });
  expect(duplicate.phase).toBe('extend');
  expect(evidence(duplicate)).toEqual({ kind: 'paired' });
  expect(run(extended, { type: 'extend', from: 'apply' }, write('apply', 'altro'), { type: 'paste', from: 'apply' }, compare('apply'),
    { type: 'help', from: 'apply' }, move('apply', 'other'), ...allYes, self('yes'), extra('teach', 'yes'))).toBe(extended);
});

it('keeps a paste on the extra text and closes even when it stays empty', () => {
  const pasted = run(extended, { type: 'pasteExtra' }, { type: 'writeExtra', answer: 'riscritto a mano' });
  expect(run(pasted, { type: 'pasteExtra' })).toBe(pasted);
  const closed = run(pasted, { type: 'finishExtra' });
  expect(closed).toMatchObject({ phase: 'compare', extra: { answer: 'riscritto a mano', copied: true, marks: null } });
  expect(closed.copied).toBe(false);
  expect(run(closed, ...allYes, extra('teach', 'yes'), { type: 'finishExtra' }, { type: 'writeExtra', answer: '' }))
    .toMatchObject({ phase: 'compare', extra: { answer: 'riscritto a mano', marks: null } });
  const empty = run(extended, { type: 'finishExtra' });
  expect(empty).toMatchObject({ phase: 'compare', extra: { answer: '', copied: false, marks: null } });
  expect(report(run(empty, ...allYes))).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'teach' });
});

it.each([['the first answer', first], ['the second answer', second.toUpperCase()], ['punctuation', '— «»']])(
  'gives no extra checks to a text equal to %s', (_, answer) => {
    const closed = run(extended, { type: 'writeExtra', answer }, { type: 'finishExtra' });
    expect(closed).toMatchObject({ phase: 'compare', extra: { answer, marks: null } });
    expect(run(closed, extra('teach', 'yes'))).toBe(closed);
  });

it('gives no extra checks when the pair itself is a duplicate', () => {
  const closed = run(paired, write('apply', first), { type: 'extend', from: 'apply' },
    { type: 'writeExtra', answer: 'Un esempio nuovo con un limite' }, { type: 'finishExtra' });
  expect(evidence(closed)).toEqual({ kind: 'duplicate' });
  expect(closed).toMatchObject({ extra: { marks: null } });
  expect(report(closed)).toEqual(retry);
});

it('reaches 5 only on a confirmed pair with both extra checks, keeping valid judgments on withdrawal', () => {
  const closed = run(extended, { type: 'writeExtra', answer: 'Spiego con un bar: oltre la capienza il margine non regge' },
    { type: 'finishExtra' });
  expect(closed).toMatchObject({ phase: 'compare', extra: { marks: { teach: 'unknown', edge: 'unknown' } } });
  const extras = run(closed, extra('teach', 'yes'), extra('edge', 'yes'));
  expect(report(extras)).toEqual(source);
  expect(report(run(extras, assess('recall', 'yes'), assess('application', 'yes'))))
    .toEqual({ kind: 'provisional', level: null, strength: 'application', gap: 'alone' });
  const confirmed = run(closed, ...allYes);
  expect(report(run(confirmed, extra('edge', 'yes')))).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'teach' });
  const taughtPair = run(confirmed, extra('teach', 'yes'));
  expect(report(taughtPair)).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'edge' });
  const full = run(taughtPair, extra('edge', 'yes'));
  expect(run(full, extra('edge', 'yes'))).toBe(full);
  expect(report(full)).toEqual({ kind: 'confirmed', level: 5, strength: 'teachAndEdge', gap: 'later' });
  expect(report(run(full, extra('edge', 'no')))).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'edge' });
  expect(report(run(full, extra('teach', 'unknown')))).toEqual({ kind: 'confirmed', level: 4, strength: 'pair', gap: 'teach' });
  const withdrawn = run(full, assess('alone', 'unknown'));
  expect(report(withdrawn)).toMatchObject({ kind: 'provisional', level: null });
  expect(report(run(withdrawn, assess('alone', 'yes')))).toEqual(report(full));
  expect(evidence(full)).toEqual(evidence(run(typed, compare('apply'), ...allYes)));
});

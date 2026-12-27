import { expect, it } from 'vitest';
import { evidence, isPair, type Evidence } from './verify-evidence';
import { advance, begin, destination, nextCase, type Case, type Path, type PathEvent, type Step } from './verify-path';

const run = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, 'apply'), path);
const write = (step: Exclude<Step, 'recognize'>, answer: string): PathEvent => ({ type: 'write', step, answer });
const move = (from: Step, via: 'more' | 'stuck' | 'other' | 'pair'): PathEvent => ({ type: 'move', from, via });
const criteria = ['recall', 'application', 'alone'] as const;
const yes = criteria.map((criterion) => ({ type: 'assess', criterion, value: 'yes' } as const));

const recalled = run(begin('recall', 'apply'), write('recall', 'Il margine è ricavi meno costi variabili'));
const paired = run(recalled, move('recall', 'pair'));
const compared = (second: string) => run(paired, write('apply', second), { type: 'compare', from: 'apply' });

it('pairs free recall with the first case, starts the second answer empty and hides the first while collecting', () => {
  expect(evidence(recalled)).toEqual({ kind: 'single' });
  expect(destination(recalled, 'pair', 'apply')).toBe('apply');
  expect(paired.current).toEqual({ step: 'apply', answer: '' });
  expect(isPair(paired)).toBe(true);
  expect(paired.pairedWith).toEqual({ step: 'recall', answer: 'Il margine è ricavi meno costi variabili' });
  expect(evidence(paired)).toEqual({ kind: 'paired' });
  for (const via of ['more', 'stuck', 'pair'] as const) expect(destination(paired, via, 'apply')).toBeUndefined();
  expect(run(paired, move('recall', 'pair'), write('recall', 'altro'), { type: 'paste', from: 'recall' })).toBe(paired);
  const typed = run(paired, write('apply', 'il margine è ricavi meno costi variabili'));
  expect(evidence(typed)).toEqual({ kind: 'paired' });
});

it('changes situation only while the second case is empty, keeping the pair and the order of encounters', () => {
  const changed = run(paired, move('apply', 'other'));
  expect(changed.current).toEqual({ step: 'audit', answer: '' });
  expect(changed.previous.map(({ step }) => step)).toEqual(['recall', 'apply']);
  expect(changed.pairedWith?.step).toBe('recall');
  expect(nextCase(changed)).toBe('handover');
  const drafted = run(changed, write('audit', 'chiedo il costo per prova'));
  expect(destination(drafted, 'other', 'apply')).toBeUndefined();
  const last = run(changed, move('audit', 'other'));
  expect(last.current.step).toBe('handover');
  expect(destination(last, 'other', 'apply')).toBeUndefined();
});

it.each<[Case, Case]>([['apply', 'audit'], ['audit', 'handover'], ['handover', 'apply']])(
  'pairs a case started from %s with free recall after skipping only empty cases', (first, second) => {
    const step = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, first), path);
    const skipped = step(begin('apply', first), write(first, ' \u200b… '), move(first, 'other'), write(second, 'scelgo il metodo che regge'));
    expect(destination(skipped, 'pair', first)).toBe('recall');
    const pair = step(skipped, move(second, 'pair'));
    expect(pair.current).toEqual({ step: 'recall', answer: '' });
    expect(pair.pairedWith).toEqual({ step: second, answer: 'scelgo il metodo che regge' });
    expect(destination(pair, 'other', first)).toBeUndefined();
    const abandoned = step(begin('apply', first), write(first, 'una bozza'), move(first, 'other'), write(second, 'altro'));
    expect(destination(abandoned, 'pair', first)).toBeUndefined();
  });

it('refuses a pair after options, traces, explanations, pasting, an empty answer or a recent cue, without touching V02', () => {
  const pasted = run(begin('recall', 'apply'), { type: 'paste', from: 'recall' }, write('recall', 'riscritto a mano'));
  const recent = run(begin('recall', 'apply', 'recent'), write('recall', 'ricavi meno costi'));
  const refused: [Path, Evidence['kind']][] = [
    [run(begin('recall', 'apply'), write('recall', '?! …')), 'single'],
    [run(begin('recall', 'apply'), move('recall', 'stuck'), { type: 'pick', answer: 'link' }, move('recognize', 'more'),
      write('reconstruct', 'un passaggio')), 'guided'],
    [run(recalled, move('recall', 'more'), write('explain', 'un dettaglio'), move('explain', 'more'), write('apply', 'una scelta')), 'single'],
    [pasted, 'copied'],
    [recent, 'recent'],
    [run(begin('recall', 'apply', 'unavailable'), write('recall', 'ricavi meno costi')), 'unavailable'],
    [run(recalled, { type: 'compare', from: 'recall' }), 'single'],
  ];
  for (const [path, reason] of refused) {
    expect(evidence(path).kind).toBe(reason);
    expect(destination(path, 'pair', 'apply')).toBeUndefined();
    expect(run(path, move(path.current.step, 'pair'))).toBe(path);
    expect(isPair(path)).toBe(false);
  }
  expect(destination(recent, 'more', 'apply')).toBe('explain');
  expect(pasted.current.answer).toBe('riscritto a mano');
});

it('keeps a pasted second answer as copied, never offering review', () => {
  const pasted = run(paired, { type: 'paste', from: 'apply' }, write('apply', 'testo incollato'));
  expect(pasted.current.answer).toBe('testo incollato');
  expect(run(pasted, { type: 'paste', from: 'apply' })).toBe(pasted);
  expect(isPair(pasted)).toBe(true);
  expect(evidence(pasted)).toEqual({ kind: 'copied' });
  const closed = run(pasted, write('apply', 'riscritto a mano'), { type: 'compare', from: 'apply' });
  expect(isPair(closed)).toBe(true);
  expect(evidence(closed)).toEqual({ kind: 'copied' });
  expect(run(closed, ...yes)).toBe(closed);
});

it.each([
  'IL MARGINE È RICAVI MENO COSTI VARIABILI.',
  'il margine è ricavi meno costi variabili。',
  '«il  margine è,\nricavi meno costi variabili»',
  'Il margine è ricavi meno costi\u200b variabili!',
  'ＩＬ ＭＡＲＧＩＮＥ è ricavi meno costi variabili…',
])('sees %j as a duplicate only once the texts are locked', (second) => {
  expect(evidence(run(paired, write('apply', second)))).toEqual({ kind: 'paired' });
  expect(evidence(compared(second))).toEqual({ kind: 'duplicate' });
});

it.each([
  ['x < 3', 'x > 3'], ['x + 1', 'x - 1'], ['3,5 m', '35 m'], ['x != 3', 'x = 3'],
  ['5 m', '5 cm'], ['12', '1 2'], ['12.3', '12 3'], ["f'(x)", 'f(x)'], ['∞', '0'],
])(
  'keeps formulas %j and %j distinct', (first, second) => {
    const path = run(begin('recall', 'apply'), write('recall', first), move('recall', 'pair'), write('apply', second),
      { type: 'compare', from: 'apply' });
    expect(evidence(path).kind).toBe('review');
  });

it('accepts a short unit as an answer but no confirmation from blank, invisible or punctuation-only text', () => {
  expect(run(paired, write('apply', '  \n'), { type: 'compare', from: 'apply' }).phase).toBe('question');
  for (const second of ['\u200b\u2060', '... ?!', '— «»']) expect(evidence(compared(second))).toEqual({ kind: 'empty' });
  expect(evidence(compared('m')).kind).toBe('review');
});

it('confirms only when all three criteria are yes, allows corrections and freezes the answers', () => {
  const review = compared('Con metà risorse controllo se il costo variabile resta sotto il ricavo per unità');
  expect(isPair(review)).toBe(true);
  expect(evidence(review)).toEqual({ kind: 'review', marks: { recall: 'unknown', application: 'unknown', alone: 'unknown' } });
  const confirmed = run(review, ...yes);
  expect(evidence(confirmed)).toEqual({ kind: 'confirmed', marks: { recall: 'yes', application: 'yes', alone: 'yes' } });
  expect(run(confirmed, yes[1]!)).toBe(confirmed);
  const doubt = run(confirmed, { type: 'assess', criterion: 'alone', value: 'no' });
  expect(evidence(doubt)).toEqual({ kind: 'review', marks: { recall: 'yes', application: 'yes', alone: 'no' } });
  const unsure = run(doubt, { type: 'assess', criterion: 'alone', value: 'unknown' });
  expect(evidence(unsure)).toEqual({ kind: 'review', marks: { recall: 'yes', application: 'yes', alone: 'unknown' } });
  expect(run(confirmed, write('apply', 'cambio'), { type: 'paste', from: 'apply' }, move('apply', 'other'),
    { type: 'compare', from: 'apply' }, { type: 'help', from: 'apply' })).toBe(confirmed);
});

it('never reviews a single draft, practice or an early judgment', () => {
  const single = run(recalled, { type: 'compare', from: 'recall' });
  expect(run(single, ...yes)).toBe(single);
  expect(evidence(single)).toEqual({ kind: 'single' });
  expect(run(paired, ...yes)).toBe(paired);
  const practice = run(paired, write('apply', 'una scelta diversa'), { type: 'help', from: 'apply' });
  expect(isPair(practice)).toBe(false);
  expect(practice.pairedWith).toBeUndefined();
  expect(evidence(practice)).toEqual({ kind: 'guided' });
  expect(run(practice, { type: 'compare', from: 'apply' }, ...yes)).toBe(practice);
  expect(evidence(run(begin('recognize', 'apply'), { type: 'pick', answer: 'order' }, { type: 'compare', from: 'recognize' })))
    .toEqual({ kind: 'guided' });
});

it('counts a repeated judgment once, and any missing check blocks confirmation', () => {
  const review = compared('Provo il metodo che richiede meno risorse');
  for (const criterion of criteria) {
    const otherTwo = yes.filter((event) => event.criterion !== criterion);
    const incomplete = run(review, ...otherTwo, ...otherTwo);
    expect(evidence(incomplete).kind).toBe('review');
    const approved = run(incomplete, { type: 'assess', criterion, value: 'yes' });
    expect(evidence(approved).kind).toBe('confirmed');
    for (const value of ['no', 'unknown'] as const) {
      const withdrawn = run(approved, { type: 'assess', criterion, value });
      expect(evidence(withdrawn)).toMatchObject({ kind: 'review', marks: { [criterion]: value } });
    }
  }
});

it('never promotes a case reached after seeing options and a trace', () => {
  const guided = run(begin('recognize', 'apply'), { type: 'pick', answer: 'link' }, move('recognize', 'more'),
    write('reconstruct', 'un passaggio'), move('reconstruct', 'more'), write('explain', 'una relazione'),
    move('explain', 'more'), write('apply', 'una scelta'));
  expect(guided.current.step).toBe('apply');
  expect(destination(guided, 'pair', 'apply')).toBeUndefined();
  expect(evidence(run(guided, { type: 'compare', from: 'apply' }, ...yes))).toEqual({ kind: 'guided' });
});

it('does not count invisible fillers as a first or second answer', () => {
  const first = run(begin('recall', 'apply'), write('recall', '\u3164'));
  expect(destination(first, 'pair', 'apply')).toBeUndefined();
  expect(evidence(run(compared('\u115f'), ...yes))).toEqual({ kind: 'empty' });
});

it.each([['ｘ＜３', 'x < 3'], ['x−1', 'x - 1'], ['caffè', 'CAFFE\u200b\u0300']])(
  'will not approve a normalized copy of %j as %j', (first, second) => {
    const closed = run(begin('recall', 'apply'), write('recall', first), move('recall', 'pair'),
      write('apply', second), { type: 'compare', from: 'apply' });
    expect(evidence(run(closed, ...yes))).toEqual({ kind: 'duplicate' });
  });

const judged = (first: string, second: string) => evidence(run(begin('recall', 'apply'), write('recall', first),
  move('recall', 'pair'), write('apply', second), { type: 'compare', from: 'apply' })).kind;

it.each([
  ['Controllo il dato – poi scelgo', 'Controllo il dato — poi scelgo'], ['dato ‐ poi', 'dato ― poi'],
  ['n!+1', 'n! + 1'], ['Funziona!', 'funziona'], ['Davvero!! Sì', 'davvero sì'], ['x!=3', 'x != 3'], ['℃', '°C'],
  ['A', '\u200bA!?'], ['3! Poi controllo', '3 poi controllo'], ['n!!?', 'n'],
  ['X²', 'x ²'], ['10\u200b⁻³', '10⁻ ³'], ['ｘ²', 'x²'], ['H₂O', 'h₂o'], ['5 ㎡', '5 m²'],
  ['5 ㍸', '5 dm²'], ['5 ㍹', '5 dm³'], ['5 ㎯', '5 rad∕s²'],
])('treats %j and %j as the same text', (first, second) => {
  expect(judged(first, second)).toBe('duplicate');
});

it.each([
  ['x-1', 'x+1'], ['x — 1', 'x 1'], ['n! + 1', 'n + 1'], ['n!', 'n'], ['3!', '3'], ['(n+1)!', '(n+1)'],
  ['x! = 3', 'x != 3'], ['℃', '℉'],
  ['n! - 1', 'n - 1'], ['n!!', 'n!'],
  ['10⁻³', '10-3'], ['x²', 'x2'], ['H₂O', 'H2O'], ['10⁻³', '10₋₃'], ['10²', '102'], ['10²³', '10² ³'],
  ['10⁻³', '10^-3'], ['H₂O', 'H_2O'], ['n²!', 'n²'], ['5 ㎡', '5 m2'],
  ['5 ㍹', '5 dm3'], ['5 ㎯', '5 rad∕s2'],
])('lets %j and %j be reviewed as different answers', (first, second) => {
  expect(judged(first, second)).toBe('review');
});

it('takes a unit written as one sign as an answer in both places', () => {
  expect(destination(run(begin('recall', 'apply'), write('recall', '℃')), 'pair', 'apply')).toBe('apply');
  expect(destination(run(paired, write('apply', '℃')), 'other', 'apply')).toBeUndefined();
  expect(evidence(compared('℃')).kind).toBe('review');
});

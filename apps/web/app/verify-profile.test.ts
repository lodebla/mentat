import { expect, it } from 'vitest';
import type { Criterion, Verdict } from './verify-evidence';
import { advance, begin, type Move, type Path, type PathEvent, type Step } from './verify-path';
import { profile, type Profile } from './verify-profile';
import { report } from './verify-report';

const run = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, 'apply'), path);
const write = (step: Exclude<Step, 'recognize'>, answer: string): PathEvent => ({ type: 'write', step, answer });
const move = (from: Step, via: Move = 'more'): PathEvent => ({ type: 'move', from, via });
const compare = (from: Step): PathEvent => ({ type: 'compare', from });
const self = (value: Verdict): PathEvent => ({ type: 'self', value });
const assess = (criterion: Criterion, value: Verdict): PathEvent => ({ type: 'assess', criterion, value });
const previous = (step: Step, value: Verdict): PathEvent => ({ type: 'assessPrevious', step, value });
const row = (step: Step, value: Verdict = 'unknown', guided = false) => ({ step, value, guided });
const none: Profile = { recognize: null, recall: null, explain: null, application: null, teach: null };
const rule = 'Il margine è il ricavo meno il costo variabile';
const choice = 'Verifico se il costo variabile per unità è sotto il ricavo';
const recalled = run(begin('recall', 'apply'), write('recall', rule));
const explained = run(recalled, move('recall'), write('explain', 'Il costo fisso non cambia con la quantità'));
const applied = run(explained, move('explain'), write('apply', choice));
const pair = run(recalled, move('recall', 'pair'), write('apply', choice));
const extension = run(pair, { type: 'extend', from: 'apply' });

it('separates the case from its explanation, even after a correction or a withdrawal', () => {
  const closed = run(applied, compare('apply'));
  const passed = run(closed, self('yes'));
  const mixed = run(passed, previous('explain', 'no'));
  expect(profile(mixed)).toEqual({ ...none, recall: row('recall'), explain: row('explain', 'no'), application: row('apply', 'yes') });
  expect(report(mixed)).toEqual(report(passed));
  expect(run(mixed, previous('explain', 'no'), previous('apply', 'no'), previous('reconstruct', 'yes'))).toBe(mixed);
  expect(profile(run(mixed, previous('explain', 'unknown')))?.explain).toEqual(row('explain'));
  const reversed = run(mixed, previous('explain', 'yes'), self('no'));
  expect(profile(reversed)).toEqual({ ...none, recall: row('recall'), explain: row('explain', 'yes'), application: row('apply', 'no') });
  expect(report(run(passed, previous('recall', 'yes')))).not.toMatchObject({ kind: 'confirmed' });
});

it('refuses feedback before comparison, in practice, and before the third answer closes', () => {
  for (const path of [applied, run(applied, { type: 'help', from: 'apply' }), extension]) {
    expect(profile(path)).toBeNull();
    expect(run(path, previous('recall', 'yes'))).toBe(path);
  }
});

it('keeps a prompt separate from an explanation and its use separate from a successful case', () => {
  const trace = run(begin('recognize', 'apply'), { type: 'pick', answer: 'link' }, move('recognize'), write('reconstruct', 'un passaggio'));
  expect(profile(run(trace, compare('reconstruct'), self('yes')))).toEqual({ ...none, recognize: row('recognize', 'unknown', true) });
  const guided = run(trace, move('reconstruct'), write('explain', 'link'), move('explain'), write('apply', choice), compare('apply'),
    previous('recognize', 'yes'), previous('explain', 'no'), self('yes'));
  for (const value of ['yes', 'no', 'unknown'] as const) {
    expect(profile(run(guided, { type: 'assessGuide', value }))).toEqual({
      ...none, recognize: row('recognize', 'yes', true), explain: row('explain', 'no', true), application: row('apply', 'yes', true),
    });
  }
});

it('retains the submitted case when a later draft is abandoned, without moving a hint backwards', () => {
  const retried = run(begin('apply', 'apply'), write('apply', choice), move('apply'), write('teach', 'Mi manca un esempio'),
    move('teach', 'stuck'), write('explain', 'Il limite è il costo'), move('explain'));
  const prompted = run(retried, write('audit', 'Dieci prove?'), move('audit', 'stuck'), write('reconstruct', 'Con metà risorse'));
  const closed = run(prompted, compare('reconstruct'), previous('apply', 'yes'));
  expect(profile(closed)).toEqual({ ...none, explain: row('explain'), application: row('apply', 'yes') });
  expect(run(closed, previous('audit', 'no'), previous('teach', 'yes'))).toBe(closed);
  const afterHint = run(prompted, move('reconstruct'), write('handover', '…'), compare('handover'), previous('apply', 'yes'));
  expect(profile(afterHint)).toEqual({ ...none, explain: row('explain'), application: row('apply', 'yes') });
  const punctuation = run(retried, write('audit', '?! …'), compare('audit'));
  expect(profile(punctuation)).toEqual({ ...none, explain: row('explain'), application: row('apply') });
});

it('compares texts only after choosing the latest completed case', () => {
  const again = run(recalled, move('recall'), write('explain', choice), move('explain'), write('apply', choice), move('apply'),
    write('teach', 'Mi blocco'), move('teach', 'stuck'), write('reconstruct', 'Costo per unità'), move('reconstruct'),
    write('audit', 'A dieci vendite il costo unitario potrebbe calare'), compare('audit'), previous('explain', 'no'));
  expect(profile(again)).toEqual({ ...none, recall: row('recall'), explain: row('explain', 'no'), application: row('audit', 'unknown', true) });
  expect(run(again, previous('apply', 'yes'))).toBe(again);
});

it('excludes a skipped draft and does not award two checks for the same written answer', () => {
  const changed = run(begin('apply', 'apply'), write('apply', choice), move('apply', 'other'), write('audit', 'Raddoppio'), compare('audit'));
  expect(profile(changed)).toEqual({ ...none, application: row('audit') });
  const same = run(recalled, move('recall'), write('explain', `${rule.toUpperCase()}.`), move('explain'), write('apply', choice), compare('apply'));
  expect(profile(same)).toEqual({ ...none, explain: row('explain'), application: row('apply') });
  expect(run(same, previous('recall', 'yes'))).toBe(same);
});

it.each([
  ['Uso `-r` per ordinare', 'Uso `-R` per ordinare'],
  ['In Vim p incolla dopo, P prima', 'In Vim P incolla dopo, p prima'],
])('keeps distinct notation in %j and %j without relaxing the independent pair', (first, second) => {
  const start = run(begin('recall', 'apply'), write('recall', first));
  const checked = run(start, move('recall'), write('explain', second), compare('explain'), previous('recall', 'yes'), self('no'));
  expect(profile(checked)).toEqual({ ...none, recall: row('recall', 'yes'), explain: row('explain', 'no') });
  const paired = run(start, move('recall', 'pair'), write('apply', second), compare('apply'));
  expect(profile(paired)).toEqual(none);
  expect(report(paired)?.kind).toBe('unmeasured');
});

it.each([
  ['A volte è a destra', 'A VOLTE È A DESTRA.'],
  ['Usa `p` e `P`', 'USA `ｐ` E `P`'],
])('still excludes a repeated answer when %j is written as %j', (first, second) => {
  const path = run(begin('recall', 'apply'), write('recall', first), move('recall'),
    write('explain', second), compare('explain'), previous('recall', 'yes'));
  expect(profile(path)).toEqual({ ...none, explain: row('explain') });
});

it('keeps the teaching example separate from the limit, even with the same wording', () => {
  const closed = run(applied, move('apply'), write('teach', 'Un esempio per chi inizia'), move('teach'),
    write('edge', 'Un esempio per chi inizia'), compare('edge'), self('yes'), previous('teach', 'no'));
  expect(profile(closed)?.teach).toEqual(row('teach', 'no'));
  expect(run(closed, previous('edge', 'no'))).toBe(closed);
});

it.each([pair, run(begin('apply', 'apply'), write('apply', choice), move('apply', 'pair'), write('recall', rule))])(
  'shows only explicit content checks in a pair ending with $current.step', (open) => {
    const closed = run(open, compare(open.current.step), assess('alone', 'yes'), assess('application', 'no'), assess('recall', 'yes'));
    expect(profile(closed)).toEqual({ ...none, recall: row('recall', 'yes'), application: row('apply', 'no') });
    expect(run(closed, previous('apply', 'yes'), previous('recall', 'no'))).toBe(closed);
  });

it('can check a distinct example before confirming a pair, and drops only an ineligible example', () => {
  const written = run(extension, { type: 'writeExtra', answer: 'Un esempio nel caso di una vendita' });
  const closed = run(written, { type: 'finishExtra' }, { type: 'assessExtra', criterion: 'teach', value: 'yes' });
  const two = { ...none, recall: row('recall'), application: row('apply') };
  expect(profile(closed)).toEqual({ ...two, teach: row('teach', 'yes') });
  expect(report(closed)?.kind).toBe('unmeasured');
  expect(profile(run(written, { type: 'pasteExtra' }, { type: 'finishExtra' }))).toEqual(two);
  expect(profile(run(written, { type: 'writeExtra', answer: rule }, { type: 'finishExtra' }))).toEqual(two);
});

it.each<[string, Path]>([
  ['a duplicate pair', run(pair, write('apply', rule.toUpperCase()))],
  ['an empty pair', run(pair, write('apply', '… ?!'))],
  ['a recent cue', run(begin('recall', 'apply', 'recent'), write('recall', rule), move('recall'), write('explain', choice))],
  ['unavailable storage', run(begin('recall', 'apply', 'unavailable'), write('recall', rule), move('recall'), write('explain', choice))],
  ['a paste', run(applied, { type: 'paste', from: 'apply' })],
])('leaves all five results blank after %s', (_, open) => {
  const closed = run(open, compare(open.current.step), assess('recall', 'yes'), self('yes'));
  expect(profile(closed)).toEqual(none);
  expect(run(closed, previous('recall', 'yes'))).toBe(closed);
});

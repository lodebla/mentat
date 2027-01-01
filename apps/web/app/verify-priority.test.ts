import { expect, it } from 'vitest';
import { evidence, type Verdict } from './verify-evidence';
import { advance, begin, type Case, type Path, type PathEvent, type Step } from './verify-path';
import { priority } from './verify-priority';
import { profile, type Skill } from './verify-profile';
import { report } from './verify-report';

const run = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, 'apply'), path);
const write = (step: Exclude<Step, 'recognize'>, answer: string): PathEvent => ({ type: 'write', step, answer });
const more = (from: Step): PathEvent => ({ type: 'move', via: 'more', from });
const check = (step: Step, value: Verdict): PathEvent => ({ type: 'assessPrevious', step, value });
const choose = (skill: Skill | null): PathEvent => ({ type: 'practice', skill });
const note = (skill: Skill, text: string): PathEvent => ({ type: 'note', skill, text });
const recall = run(begin('recall', 'apply'), write('recall', 'Posso tornare a un istante preciso.'));
const explain = run(recall, more('recall'), write('explain', 'Una replica non basta.'));
const application = run(explain, more('explain'), write('apply', 'Scelgo la copia locale.'));
const teach = run(application, more('apply'), write('teach', 'Ripristina prima della cancellazione.'));
const edge = run(teach, more('teach'), write('edge', 'Se anche la copia viene cancellata non posso recuperarla.'));
const close = (path: Path, value: Verdict) => run(path, { type: 'compare', from: path.current.step }, { type: 'self', value });
function advice(path: Path) {
  if (path.phase !== 'compare') throw new Error('Expected a comparison');
  return priority(path, profile(path)!, report(path)!.gap);
}

it.each([application, teach, edge])('keeps the failed explanation in view after $current.step, until corrected', (path) => {
  const failed = run(close(path, 'yes'), check('recall', 'yes'), check('apply', 'yes'), check('teach', 'yes'), check('explain', 'no'));
  expect(advice(failed)).toBe('explain');
  const uncertain = run(failed, check('explain', 'unknown'));
  expect(advice(uncertain)).toBe('explain');
  expect(profile(uncertain)?.explain?.value).toBe('unknown');
  const restored = run(uncertain, check('explain', 'yes'));
  expect(advice(restored)).toBe(path === teach ? 'edge' : 'pair');
  expect(report(restored)).toEqual(report(failed));
});

it('takes an explicit difficulty before an unchecked, absent or successful step, with the current miss first', () => {
  const earlier = run(close(explain, 'yes'), check('recall', 'no'));
  expect(advice(earlier)).toBe('recall');
  expect(advice(run(earlier, { type: 'self', value: 'unknown' }))).toBe('recall');
  expect(advice(run(earlier, { type: 'self', value: 'no' }))).toBe('explain');
  expect(advice(run(earlier, check('recall', 'yes')))).toBe('application');
  const two = run(close(teach, 'yes'), check('recall', 'no'), check('explain', 'no'), check('apply', 'yes'));
  expect(advice(two)).toBe('explain');
  expect(advice(run(two, check('apply', 'unknown')))).toBe('recall');
  expect(advice(run(close(edge, 'no'), check('recall', 'no')))).toBe('edge');
});

it.each<Case>(['apply', 'audit', 'handover'])('distinguishes a checked case from an open question on %s', (step) => {
  const decision = run(begin('apply', step), write(step, 'Scelgo in base al tempo necessario.'));
  const example = run(decision, more(step), write('teach', 'Un esempio per chi inizia.'));
  const closed = close(example, 'yes');
  expect(advice(closed)).toBe('application');
  expect(advice(run(closed, check(step, 'no')))).toBe('application');
  expect(advice(run(closed, check(step, 'yes')))).toBe('edge');
});

it('does not turn a missing or unusable observation into a failed skill, even after practice', () => {
  const invalid = run(recall, { type: 'paste', from: 'recall' });
  const blanks = run(begin('recall', 'apply'), write('recall', '… !'));
  for (const path of [invalid, blanks, ...(['recent', 'unavailable'] as const).map(entry =>
    run(begin('recall', 'apply', entry), write('recall', 'Ricordo la regola.')))]) {
    const result = run(close(path, 'no'), choose('recall'), note('recall', 'Bozza'), { type: 'self', value: 'yes' });
    expect(advice(result)).toBe('retry');
    expect(profile(result)).toEqual({ recognize: null, recall: null, explain: null, application: null, teach: null });
    expect(report(result)?.kind).toBe('unmeasured');
  }
  expect(advice(close(recall, 'unknown'))).toBe('source');
  expect(advice(close(recall, 'yes'))).toBe('application');
});

it('does not replace a choice when a check changes or accept a stale draft for another skill', () => {
  const result = run(close(teach, 'yes'), check('explain', 'no'), check('apply', 'yes'));
  const open = run(result, choose('teach'), note('teach', 'Il mio esempio'));
  const switched = run(open, choose('explain'), note('explain', 'Il vincolo'));
  expect(run(switched, note('teach', 'Tardivo'))).toBe(switched);
  expect(run(switched, choose('explain'), note('explain', 'Il vincolo'))).toBe(switched);
  const amended = run(switched, check('explain', 'yes'));
  expect(advice(amended)).toBe('recall');
  expect(amended).toMatchObject({ practice: 'explain', notes: { teach: 'Il mio esempio', explain: 'Il vincolo' } });
  const hidden = run(amended, choose(null));
  expect(run(hidden, note('explain', 'Tardivo'))).toBe(hidden);
  expect(run(hidden, choose('teach'), note('teach', ''))).toMatchObject({ practice: 'teach', notes: { explain: 'Il vincolo', teach: '' } });
  expect(profile(switched)).toEqual(profile(result));
  expect(report(switched)).toEqual(report(result));
  expect(evidence(switched)).toEqual(evidence(result));
});

it('reserves practice for comparison and cannot earn or preserve a level by writing notes', () => {
  const pair = run(recall, { type: 'move', from: 'recall', via: 'pair' }, write('apply', 'Scelgo il metodo meno costoso.'));
  const extending = run(pair, { type: 'extend', from: 'apply' });
  const edits = [choose('teach'), note('teach', 'Un esempio e il suo limite')];
  for (const path of [pair, extending, run(pair, { type: 'help', from: 'apply' })]) expect(run(path, ...edits)).toBe(path);
  const compared = run(extending, { type: 'writeExtra', answer: 'Quando non è possibile tornare indietro.' }, { type: 'finishExtra' });
  const confirmed = run(compared, { type: 'assess', criterion: 'recall', value: 'yes' },
    { type: 'assess', criterion: 'application', value: 'yes' }, { type: 'assess', criterion: 'alone', value: 'yes' });
  const practice = run(confirmed, ...edits);
  expect(advice(practice)).toBe('teach');
  expect(report(practice)?.level).toBe(4);
  const complete = run(practice, { type: 'assessExtra', criterion: 'teach', value: 'yes' }, { type: 'assessExtra', criterion: 'edge', value: 'yes' });
  expect(advice(complete)).toBe('later');
  expect(report(complete)?.level).toBe(5);
  const withdrawn = run(complete, { type: 'assess', criterion: 'alone', value: 'no' }, ...edits);
  expect(advice(withdrawn)).toBe('alone');
  expect(report(withdrawn)?.level).toBeNull();
  expect(withdrawn).toMatchObject({ practice: 'teach', notes: { teach: 'Un esempio e il suo limite' } });
});

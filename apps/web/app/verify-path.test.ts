import { expect, it } from 'vitest';
import { advance, begin, destination, nextCase, type Case, type Path, type PathEvent, type Step } from './verify-path';

const run = (path: Path, ...events: PathEvent[]) => events.reduce((p, e) => advance(p, e, 'apply'), path);

it('offers recognition on a blank, reconstruction on a partial answer, and never reuses the recall prompt', () => {
  const first = begin('recall', 'apply');
  const stuck = { type: 'move', from: 'recall', via: 'stuck' } as const;
  const blank = run(first, { type: 'write', step: 'recall', answer: ' \n ' });
  expect(destination(blank, 'more', 'apply')).toBeUndefined();
  expect(run(blank, { type: 'compare', from: 'recall' })).toBe(blank);
  expect(run(blank, stuck).current.step).toBe('recognize');
  const partial = run(first, { type: 'write', step: 'recall', answer: '  il primo passo ' }, stuck);
  expect(partial.current).toEqual({ step: 'reconstruct', answer: '' });
  expect(run(partial, stuck, { type: 'write', step: 'recall', answer: '' }, { type: 'help', from: 'recall' })).toBe(partial);
  const last = run(partial, { type: 'move', from: 'reconstruct', via: 'stuck' });
  expect(last.previous).toEqual([{ step: 'recall', answer: '  il primo passo ' }, { step: 'reconstruct', answer: '' }]);
  expect(destination(last, 'stuck', 'apply')).toBeUndefined();
  expect(last.phase).toBe('question');
  expect(nextCase(last)).toBeUndefined();
});

it('keeps recognition distinct from free text and makes each further task optional', () => {
  const first = begin('recognize', 'apply');
  expect(run(first, { type: 'write', step: 'explain', answer: 'testo vecchio' })).toBe(first);
  let path = run(first, { type: 'pick', answer: 'order' }, { type: 'move', via: 'more', from: 'recognize' });
  expect(path.previous).toEqual([{ step: 'recognize', answer: 'order' }]);
  expect(run(path, { type: 'pick', answer: 'link' })).toBe(path);
  for (const step of ['reconstruct', 'explain', 'apply', 'teach', 'edge'] as const) {
    expect(path.current).toEqual({ step, answer: '' });
    const written = run(path, { type: 'write', step, answer: `Risposta ${step}` });
    expect(run(written, { type: 'compare', from: step }).phase).toBe('compare');
    path = run(written, { type: 'move', via: 'more', from: step });
  }
  expect(path.current).toEqual({ step: 'edge', answer: 'Risposta edge' });
  expect(destination(path, 'stuck', 'apply')).toBeUndefined();
  expect(nextCase(path)).toBe('audit');
});

it.each<[Case, Case, Case]>([
  ['apply', 'audit', 'handover'], ['audit', 'handover', 'apply'], ['handover', 'apply', 'audit'],
])('changes the situation from %s without recycling it after an explanation', (first, second, third) => {
  const start = begin('apply', first);
  expect(start.current.step).toBe(first);
  const step = (path: Path, event: PathEvent) => advance(path, event, first);
  const other = (from: Step) => ({ type: 'move', from, via: 'other' } as const);
  const changed = step(step(start, { type: 'write', step: first, answer: 'manca un dato' }), other(first));
  expect(changed.current.step).toBe(second);
  expect(nextCase(changed)).toBe(third);
  const last = step(changed, other(second));
  expect(last.current.step).toBe(third);
  expect(step(last, other(third))).toBe(last);
  expect(last.previous[0]).toEqual({ step: first, answer: 'manca un dato' });
  const simpler = step(last, { type: 'move', via: 'stuck', from: third });
  expect(simpler.current.step).toBe('explain');
  const explained = step(simpler, { type: 'write', step: 'explain', answer: 'una differenza' });
  expect(destination(explained, 'more', first)).toBeUndefined();
  expect(nextCase(explained)).toBe(first);
});

it('preserves partial drafts and cannot turn practice into an unaided answer or reopen a comparison', () => {
  const draft = run(begin('recall', 'apply'), { type: 'write', step: 'recall', answer: 'In parte' });
  for (const type of ['help', 'compare'] as const) {
    const end = run(draft, { type, from: 'recall' });
    expect(end.phase).toBe(type);
    expect(end.current.answer).toBe('In parte');
    expect(destination(end, 'more', 'apply')).toBeUndefined();
    expect(run(end, { type: 'write', step: 'recall', answer: '' }, { type: 'move', via: 'stuck', from: 'recall' },
      { type: 'compare', from: 'recall' }, { type: 'help', from: 'recall' })).toBe(end);
  }
});

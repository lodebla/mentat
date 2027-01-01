import { expect, it } from 'vitest';
import { blocksLesson, startLesson, lesson, selectionProblem } from './notebook-lesson';

const quote = 'Se manca il badge non puoi entrare.';
const passage = { sourceId: 'aa', version: 1, start: 5, end: 5 + quote.length };
const picked = { passage, quote, title: 'Ingresso' };

it('seleziona al massimo tre brani di testo distinti e separa due occorrenze dal duplicato', () => {
  expect(selectionProblem([], picked)).toBeNull();
  expect(selectionProblem([picked], picked)).toEqual(expect.stringContaining('già scelto'));
  const at = (start: number) => ({ ...picked, passage: { ...passage, start, end: start + quote.length } });
  expect(selectionProblem([picked], at(105))).toBeNull();
  expect(selectionProblem([picked, at(105)], at(205))).toBeNull();
  expect(selectionProblem([picked, at(105), at(205)], at(305))).toEqual(expect.stringContaining('tre'));
  expect(selectionProblem([], { ...picked, quote: 'A'.repeat(23) })).toEqual(expect.stringContaining('24 caratteri'));
  expect(selectionProblem([], { ...picked, quote: 'A'.repeat(24) })).toBeNull();
  expect(selectionProblem([], { ...picked, quote: '𝞴'.repeat(1000) })).toBeNull();
  for (const text of [' ', 'Se manca', '𝞴'.repeat(1000) + 'x', `\uFFFC${quote}`, ' '.repeat(27) + 'x', quote + '\ud800']) {
    expect(selectionProblem([], { ...picked, quote: text })).toBeTruthy();
  }
});

it('non confonde la difficoltà rimasta aperta in un pretest interrotto con una prova ancora in corso', () => {
  const exercise = { exerciseId: 'ex', sessionId: null, phase: 'difficulty_pending' } as const;
  const running = { status: 'running', currentExerciseId: 'ex' } as const;
  expect(blocksLesson({ ...exercise, phase: 'awaiting_answer' })).toBe(true);
  expect(blocksLesson(exercise, running)).toBe(true);
  expect(blocksLesson(exercise, undefined, running)).toBe(true);
  expect(blocksLesson(exercise, { status: 'concluded', currentExerciseId: 'ex' })).toBe(false);
  expect(blocksLesson(exercise, undefined, { ...running, currentExerciseId: 'other' })).toBe(false);
  expect(blocksLesson({ ...exercise, sessionId: 'studio' })).toBe(true);
  expect(blocksLesson({ ...exercise, phase: 'evaluated' }, running)).toBe(false);
});

it('la prima risposta non diventa la revisione e le note dopo la rilettura non diventano tentativi', () => {
  let state = startLesson(2);
  const at = (index: number, type: 'try' | 'read' | 'compare' | 'next' | 'leave') => { state = lesson(state, { index, type }); };
  at(0, 'next'); at(0, 'compare');
  expect(state.current).toBeNull();
  at(0, 'try'); at(0, 'compare'); at(0, 'next');
  expect(state.current?.phase).toBe('recall');
  state = lesson(state, { index: 0, type: 'write', phase: 'recall', text: 'Prima idea' });
  at(0, 'read');
  expect(state.current?.phase).toBe('recall');
  at(0, 'compare'); at(0, 'try');
  state = lesson(state, { index: 0, type: 'write', phase: 'compare', text: 'Rettifica' });
  state = lesson(state, { index: 0, type: 'write', phase: 'recall', text: 'Vecchio evento' });
  at(0, 'next'); at(0, 'next'); at(1, 'try');
  state = lesson(state, { index: 0, type: 'write', phase: 'recall', text: 'Altra risposta' });
  expect(state.current?.draft).toBe('');
  at(1, 'read');
  state = lesson(state, { index: 1, type: 'write', phase: 'compare', text: 'Dopo la lettura' });
  at(1, 'next'); at(2, 'try'); at(2, 'next');
  expect(state.done).toEqual([{ first: 'Prima idea', draft: 'Rettifica' }, { first: null, draft: 'Dopo la lettura' }]);
  expect(state.current).toBeNull();
});

it('se si riapre il Notebook durante la prova, anche con Esc, il resto è confronto con il testo', () => {
  for (const draft of ['', '   ', 'Serve il badge']) {
    const pause = lesson(startLesson(1), { index: 0, type: 'try' });
    const written = lesson(pause, { index: 0, type: 'write', phase: 'recall', text: draft });
    const shown = lesson(written, { index: 0, type: 'leave' });
    expect(shown.current).toMatchObject({ phase: 'compare', first: draft.trim() ? draft : null, draft: draft.trim() ? draft : '' });
    expect(lesson(shown, { index: 0, type: 'try' })).toBe(shown);
  }
});

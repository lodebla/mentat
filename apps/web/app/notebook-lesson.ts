import { LESSON_PASSAGES, lessonTextProblem, samePassage, type ExerciseView, type NotebookPassage, type PretestView, type TestOutView } from '@mentat/contract';
import { recall, startRecall, type Recall } from './notebook-recall';

export type Picked = { passage: NotebookPassage; title: string; quote: string };
export function selectionProblem(picked: readonly Picked[], item: Picked): string | null {
  if (picked.length >= LESSON_PASSAGES) return 'Hai già scelto tre brani. Rimuovine uno per aggiungerne un altro.';
  if (picked.some(other => samePassage(other.passage, item.passage))) return 'Hai già scelto questo brano.';
  return lessonTextProblem(item.quote);
}

/** Interrupted assessments keep the answer and its unfinished difficulty, but no longer hold the Tutor. */
export function blocksLesson(exercise: Pick<ExerciseView, 'exerciseId' | 'sessionId' | 'phase'>,
  pretest?: Pick<PretestView, 'status' | 'currentExerciseId'>, testOut?: Pick<TestOutView, 'status' | 'currentExerciseId'>) {
  if (exercise.phase === 'evaluated' || exercise.phase === 'error') return false;
  // The event arrives before the snapshot. It includes standalone questions; abandoned
  // questions are absent from snapshots, which also report pending work via exerciseInFlight.
  if (exercise.sessionId || exercise.phase === 'awaiting_answer') return true;
  return (pretest?.status === 'running' && pretest.currentExerciseId === exercise.exerciseId)
    || (testOut?.status === 'running' && testOut.currentExerciseId === exercise.exerciseId);
}

export type Comparison = { first: string | null; draft: string };
export type Practice = { total: number; done: readonly Comparison[]; current: Recall | null };
export type PracticeAction = { index: number } & (
  | { type: 'try' | 'read' | 'compare' | 'next' | 'leave' }
  | { type: 'write'; phase: 'recall' | 'compare'; text: string }
);

export function startLesson(total: number): Practice {
  return { total, done: [], current: null };
}

/** Before the question, current is null. Leaving the covered question reveals the reader, even via Escape. */
export function lesson(state: Practice, event: PracticeAction): Practice {
  const { current, done } = state;
  if (event.index !== done.length || done.length === state.total) return state;
  if (!current) return event.type === 'try' ? { ...state, current: startRecall() } : state;
  if (event.type === 'try' || (event.type === 'write' && event.phase !== current.phase)) return state;
  if (event.type === 'next') {
    if (current.phase !== 'compare') return state;
    return { ...state, done: [...done, { first: current.first, draft: current.draft }], current: null };
  }
  const updated = recall(current, event.type === 'leave'
    ? { type: current.draft.trim() ? 'compare' : 'read' }
    : event.type === 'write' ? event : { type: event.type });
  return updated === current ? state : { ...state, current: updated };
}

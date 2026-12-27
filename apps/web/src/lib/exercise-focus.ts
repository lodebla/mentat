import type { ExerciseView } from '@mentat/contract';

export type ExerciseFocus =
  | { kind: 'start' }
  | { kind: 'criterion'; criterionId: string }
  | { kind: 'extra'; optionId: string };

type EvaluatedView = Extract<ExerciseView, { phase: 'evaluated' }>;

export function isOpenToHelp(view: ExerciseView | null): view is EvaluatedView {
  if (view?.phase !== 'evaluated' || view.contestation) return false;
  const { outcome, detail } = view.evidence;
  return outcome !== 'pass' && !(Array.isArray(detail?.flags) && detail.flags.length > 0);
}

export function exerciseFocus(view: ExerciseView | null): ExerciseFocus | undefined {
  if (!isOpenToHelp(view)) return;
  const { outcome, criteria, detail } = view.evidence;
  if (view.answer.kind === 'dont_know') return outcome === 'fail' ? { kind: 'start' } : undefined;
  if (outcome !== 'partial') return;
  if (view.answer.response.type === 'multiple_choice') {
    const extra = detail?.incorrectSelectedOptionIds;
    if (!Array.isArray(extra)) return;
    if (extra.length > 0) {
      const [optionId] = extra;
      return typeof optionId === 'string' && optionId ? { kind: 'extra', optionId } : undefined;
    }
  }
  const missed = criteria.find(({ met }) => !met);
  return missed && { kind: 'criterion', criterionId: missed.id };
}

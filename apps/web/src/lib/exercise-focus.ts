import type { ExerciseView } from '@mentat/contract';
import { isCompleteReviewerClaim } from '@mentat/engine';

export type ExerciseFocus =
  | { kind: 'start' }
  | { kind: 'criterion'; criterionId: string }
  | { kind: 'extra'; optionId: string };

type EvaluatedView = Extract<ExerciseView, { phase: 'evaluated' }>;

function isUncontestedGrade(view: ExerciseView | null): view is EvaluatedView {
  return view?.phase === 'evaluated' && !view.contestation;
}

export function isOpenToHelp(view: ExerciseView | null): view is EvaluatedView {
  if (!isUncontestedGrade(view)) return false;
  const { outcome, detail } = view.evidence;
  return outcome !== 'pass' && !(Array.isArray(detail?.flags) && detail.flags.length > 0);
}

const NO_QUOTES: readonly string[] = [];

export function offCriterionQuotes(view: ExerciseView | null): readonly string[] {
  if (!isUncontestedGrade(view) || view.answer.kind !== 'answer') return NO_QUOTES;
  const { type, text } = view.answer.response;
  const detail = view.evidence.detail;
  if (type !== 'open_short' || typeof text !== 'string') return NO_QUOTES;
  if (!Array.isArray(detail?.flags) || detail.flags.length > 0) return NO_QUOTES;
  if (!Array.isArray(detail.misconceptions)) return NO_QUOTES;
  const misconceptions: unknown[] = detail.misconceptions;
  const quotes: string[] = [];
  for (const entry of misconceptions) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { criterionId, quote } = entry as Record<string, unknown>;
    if (criterionId === null && typeof quote === 'string' && isCompleteReviewerClaim(text, quote)) quotes.push(quote);
  }
  return quotes;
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

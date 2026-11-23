/** One valid evaluated trial of a target at a level, as the evidence records it. */
export interface TrialOutcome {
  readonly verdict: 'pass' | 'partial' | 'fail';
  readonly evaluatedAt: Date;
}

export type TrialSource = 'tutor_study' | 'code_selected' | 'review';

export interface ExplainAgainInput {
  /** The trials of one target and level, any order; outcomes that tie on the instant keep their given order. */
  readonly outcomes: readonly TrialOutcome[];
  readonly source: TrialSource;
  /** A trial of the target is open: the offer is only for the moment before the next one. */
  readonly trialOpen: boolean;
}

export interface ExplainAgainDecision {
  /** «Spiegami di nuovo questo» is available now, before the third trial; it never blocks, grades or skips anything. */
  readonly offer: boolean;
  /** Consecutive non-pass outcomes ending at the latest evaluated trial. */
  readonly consecutiveNonPass: number;
  /** The Tutor's `exercise` action stops while the last two trials are not passed; trials the code chooses are never blocked. */
  readonly blocksTutorExercise: boolean;
}

/** Whether the latest two valid trials were both not passed. */
export function hasPersistentError(verdicts: readonly TrialOutcome['verdict'][]): boolean {
  return verdicts.length >= 2 && verdicts.slice(-2).every((verdict) => verdict !== 'pass');
}

/**
 * Time is explicit: the order is the evaluation instant each outcome carries, never the clock of the caller.
 * Two consecutive non-pass outcomes on the same target and level make «Spiegami di nuovo questo» available before the third trial.
 * Only the Tutor's study turns are blocked by them; review, pretest and test-out follow the code's choice and merely show the offer.
 */
export function decideExplainAgain(input: ExplainAgainInput): ExplainAgainDecision {
  const evaluated = input.outcomes
    .map((outcome, order) => ({ outcome, order }))
    .sort((a, b) => a.outcome.evaluatedAt.getTime() - b.outcome.evaluatedAt.getTime() || a.order - b.order)
    .map(({ outcome }) => outcome.verdict);
  let consecutiveNonPass = 0;
  for (let index = evaluated.length - 1; index >= 0 && evaluated[index] !== 'pass'; index--) consecutiveNonPass++;
  const persistent = hasPersistentError(evaluated);
  return {
    offer: persistent && !input.trialOpen,
    consecutiveNonPass,
    blocksTutorExercise: persistent && input.source === 'tutor_study',
  };
}

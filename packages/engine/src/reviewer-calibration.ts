import type { ExerciseScoringOutcome } from './exercises';

/**
 * Agreement and leniency of the Reviewer against the human outcomes of the controlled reference set (§9, §17.3; I17). Only the cases the
 * Reviewer actually graded enter the measure: technical failures (refused, not run, unavailable, invalid verdicts) are counted apart and
 * are never a `fail`. A sample too small or without variety is «not evaluable», never a positive result, and no value here authorizes
 * anything: the opening reference also asks for an independent check.
 */

/** Ordered outcomes and their scores: `fail = 0`, `partial = 0.5`, `pass = 1`. */
export const REVIEWER_OUTCOME_SCORE: Readonly<Record<ExerciseScoringOutcome, number>> = { fail: 0, partial: 0.5, pass: 1 };
const ORDERED: readonly ExerciseScoringOutcome[] = ['fail', 'partial', 'pass'];

/** Initial operating criteria for the opening (spec Iterazione, «Riferimento per l'apertura»): a reference to read, not a gate. */
export const REVIEWER_OPENING_REFERENCE = {
  responses: 100,
  domain: 'main',
  qwkMin: 0.7,
  leniencyMax: 0.15,
  independentVerification: true,
} as const;

/** The Reviewer configuration a grade is bound to: prompt version and model configuration (`<prompt>/<model>`). */
export function reviewerVersionOf(promptVersion: string, modelConfigId: string): string {
  return `${promptVersion}/${modelConfigId.slice(0, 12)}`;
}

export interface ReviewerCalibrationPair {
  readonly human: ExerciseScoringOutcome;
  readonly reviewer: ExerciseScoringOutcome;
}

export interface ReviewerCalibrationRequirements {
  /** Graded cases needed for a measure. */
  readonly minimumCases: number;
}

export type ReviewerCalibrationEvaluation =
  | { readonly status: 'evaluable'; readonly qwk: number; readonly meanLeniency: number }
  | { readonly status: 'not_evaluable'; readonly reason: 'too_few_cases' | 'no_outcome_variety' };

/**
 * Quadratic weighted kappa on the three ordered outcomes and mean leniency (Reviewer − human). Evaluable only with at least
 * `minimumCases` pairs and at least two distinct human outcomes: without them the agreement expected by chance is degenerate.
 */
export function reviewerCalibration(pairs: readonly ReviewerCalibrationPair[], requirements: ReviewerCalibrationRequirements): ReviewerCalibrationEvaluation {
  if (pairs.length === 0 || pairs.length < requirements.minimumCases) return { status: 'not_evaluable', reason: 'too_few_cases' };
  if (new Set(pairs.map(({ human }) => human)).size < 2) return { status: 'not_evaluable', reason: 'no_outcome_variety' };
  const n = pairs.length;
  const observed = ORDERED.map(() => ORDERED.map(() => 0));
  for (const { human, reviewer } of pairs) observed[ORDERED.indexOf(human)]![ORDERED.indexOf(reviewer)]! += 1 / n;
  const humanShare = observed.map((row) => row.reduce((sum, value) => sum + value, 0));
  const reviewerShare = ORDERED.map((_, column) => observed.reduce((sum, row) => sum + row[column]!, 0));
  let disagreement = 0;
  let chance = 0;
  for (let row = 0; row < ORDERED.length; row += 1) {
    for (let column = 0; column < ORDERED.length; column += 1) {
      const weight = ((row - column) / (ORDERED.length - 1)) ** 2;
      disagreement += weight * observed[row]![column]!;
      chance += weight * humanShare[row]! * reviewerShare[column]!;
    }
  }
  const meanLeniency = pairs.reduce((sum, { human, reviewer }) => sum + REVIEWER_OUTCOME_SCORE[reviewer] - REVIEWER_OUTCOME_SCORE[human], 0) / n;
  return { status: 'evaluable', qwk: 1 - disagreement / chance, meanLeniency };
}

/**
 * Compares Elo predictions saved before the answer with what was then observed
 * (Iterazione spec, «Vista tester»). Uses the original prediction only; a rising rating is
 * never read as proof of efficacy and a single miss never judges the model.
 */

import type { EloAdministrationRow } from './elo-explanation';

export const ELO_CALIBRATION_VERSION = 'elo-calibration-v1';

/** Initial, uncalibrated: below this a band is declared insufficient. */
export const DEFAULT_MIN_CALIBRATION_SAMPLE = 10;

export interface CalibrationCase {
  /** One per administration: recalculations of the same prediction do not add cases. */
  readonly predictionId: string;
  /** `predictedValue` persisted before the answer. */
  readonly originalPrediction: number;
  readonly level: 1 | 2 | 3;
  readonly domain: string;
  readonly policyVersion: string;
  /** The Reviewer configuration (`<prompt>/<model>`) the evidence was judged under; null when no Reviewer judged it (a closed item, or no evidence). */
  readonly reviewerVersion: string | null;
  readonly outcome:
    | 'pass'
    | 'not_pass'
    /** Contested or invalidated evidence. */
    | 'invalid_evidence'
    /** The Elo update was skipped or never recorded. */
    | 'missing_update'
    /** No compatible outcome, e.g. interrupted or evaluation unavailable. */
    | 'not_measurable';
}

export interface CalibrationBand {
  /** `[from, to)`, the last band includes 1. */
  readonly from: number;
  readonly to: number;
  readonly count: number;
  readonly status: 'empty' | 'insufficient' | 'sufficient';
  /** `null` when the band is empty. */
  readonly meanPrediction: number | null;
  readonly observedPassFrequency: number | null;
}

export interface CalibrationGroup {
  readonly level: 1 | 2 | 3;
  readonly domain: string;
  readonly policyVersion: string;
  readonly reviewerVersion: string | null;
  readonly measured: number;
  readonly bands: readonly CalibrationBand[];
  /** Kept apart from failures. */
  readonly excluded: { readonly invalidEvidence: number; readonly missingUpdate: number; readonly notMeasurable: number };
}

export interface CalibrationReport {
  readonly version: typeof ELO_CALIBRATION_VERSION;
  readonly minSample: number;
  /** One group per level, domain, policy version and Reviewer configuration: incompatible configurations are never pooled. */
  readonly groups: readonly CalibrationGroup[];
  /** More than one policy version is present: the groups are not comparable with each other. */
  readonly mixedPolicyVersions: boolean;
  /** More than one Reviewer configuration judged the cases: the groups are not comparable with each other. */
  readonly mixedReviewerVersions: boolean;
}

const BAND_COUNT = 5;

/** Why an update was skipped, as the cases tell it apart. */
const INVALID_REASONS = new Set(['contested', 'invalidated']);
const UNMEASURABLE_REASONS = new Set(['technical_failure', 'empty', 'off_topic']);
const excludedOutcome = (reason: string | undefined): CalibrationCase['outcome'] =>
  reason !== undefined && INVALID_REASONS.has(reason) ? 'invalid_evidence' : reason !== undefined && UNMEASURABLE_REASONS.has(reason) ? 'not_measurable' : 'missing_update';

export interface CalibrationContext {
  readonly domain: string;
  /** From the evidence of the administration, when it has one. */
  readonly reviewerVersion: string | null;
  /** The evaluation of the answer ended in `error`: it has no evidence and no update. */
  readonly evaluationFailed: boolean;
  /** The evidence was contested: that is the authority on its validity, whatever reason a skipped update carries. */
  readonly evidenceInvalid: boolean;
}

/**
 * The case an administration makes for the comparison, from what the tester view explains of it: the prediction saved before the answer (never the one
 * an update used, nor a recalculated one) and the outcome Elo took from the evidence. A recalculation is the same case, read by its figures: it is never
 * a second trial, and it does not make a trial of an update the evaluation skipped or never recorded (a replay applies what the original could not).
 * Null while there is nothing to compare yet (not answered or not evaluated).
 */
export function calibrationCaseOf(row: EloAdministrationRow, context: CalibrationContext): CalibrationCase | null {
  const base = { predictionId: row.prediction.predictionId, originalPrediction: row.originalPrediction, level: row.level, domain: context.domain, policyVersion: row.prediction.policyVersion, reviewerVersion: context.reviewerVersion };
  const outcome = ((): CalibrationCase['outcome'] | null => {
    if (context.evidenceInvalid) return 'invalid_evidence';
    if (row.state === 'pending') return row.grade !== null ? 'missing_update' : context.evaluationFailed ? 'not_measurable' : null;
    if (row.state === 'skipped') return excludedOutcome(row.reason);
    if (row.state === 'recalculated') {
      if (row.recalculationOutcome === 'excluded') return excludedOutcome(row.excludedBecause);
      if (row.original?.state !== 'applied') return 'missing_update';
    }
    return row.eloScore === 1 ? 'pass' : row.eloScore === 0 ? 'not_pass' : 'missing_update';
  })();
  return outcome === null ? null : { ...base, outcome };
}

export function compareEloPredictions(cases: readonly CalibrationCase[], minSample: number = DEFAULT_MIN_CALIBRATION_SAMPLE): CalibrationReport {
  if (!Number.isInteger(minSample) || minSample < 1) throw new RangeError('minSample must be a positive integer.');
  const seen = new Set<string>();
  const grouped = new Map<string, CalibrationCase[]>();
  for (const entry of cases) {
    if (seen.has(entry.predictionId)) continue;
    seen.add(entry.predictionId);
    if (!(entry.originalPrediction >= 0 && entry.originalPrediction <= 1)) throw new RangeError('originalPrediction must be a probability.');
    const key = JSON.stringify([entry.level, entry.domain, entry.policyVersion, entry.reviewerVersion]);
    const group = grouped.get(key);
    if (group) group.push(entry);
    else grouped.set(key, [entry]);
  }

  const groups = [...grouped.values()].map((entries): CalibrationGroup => {
    const first = entries[0]!;
    const measured = entries.filter((entry) => entry.outcome === 'pass' || entry.outcome === 'not_pass');
    const bands = Array.from({ length: BAND_COUNT }, (_, index): CalibrationBand => {
      const inBand = measured.filter((entry) => Math.min(Math.floor(entry.originalPrediction * BAND_COUNT), BAND_COUNT - 1) === index);
      const count = inBand.length;
      return {
        from: index / BAND_COUNT,
        to: (index + 1) / BAND_COUNT,
        count,
        status: count === 0 ? 'empty' : count < minSample ? 'insufficient' : 'sufficient',
        meanPrediction: count === 0 ? null : inBand.reduce((sum, entry) => sum + entry.originalPrediction, 0) / count,
        observedPassFrequency: count === 0 ? null : inBand.filter((entry) => entry.outcome === 'pass').length / count,
      };
    });
    const countOf = (outcome: CalibrationCase['outcome']) => entries.filter((entry) => entry.outcome === outcome).length;
    return {
      level: first.level,
      domain: first.domain,
      policyVersion: first.policyVersion,
      reviewerVersion: first.reviewerVersion,
      measured: measured.length,
      bands,
      excluded: { invalidEvidence: countOf('invalid_evidence'), missingUpdate: countOf('missing_update'), notMeasurable: countOf('not_measurable') },
    };
  });
  groups.sort((left, right) => left.domain.localeCompare(right.domain) || left.level - right.level || left.policyVersion.localeCompare(right.policyVersion) || (left.reviewerVersion ?? '').localeCompare(right.reviewerVersion ?? ''));

  return {
    version: ELO_CALIBRATION_VERSION,
    minSample,
    groups,
    mixedPolicyVersions: new Set(groups.map((group) => group.policyVersion)).size > 1,
    mixedReviewerVersions: new Set(groups.flatMap((group) => group.reviewerVersion === null ? [] : [group.reviewerVersion])).size > 1,
  };
}

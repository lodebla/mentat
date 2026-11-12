/**
 * Compares Elo predictions saved before the answer with what was then observed
 * (Iterazione spec, «Vista tester»). Uses the original prediction only; a rising rating is
 * never read as proof of efficacy and a single miss never judges the model.
 */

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
  readonly measured: number;
  readonly bands: readonly CalibrationBand[];
  /** Kept apart from failures. */
  readonly excluded: { readonly invalidEvidence: number; readonly missingUpdate: number; readonly notMeasurable: number };
}

export interface CalibrationReport {
  readonly version: typeof ELO_CALIBRATION_VERSION;
  readonly minSample: number;
  /** One group per level, domain and policy version: incompatible configurations are never pooled. */
  readonly groups: readonly CalibrationGroup[];
  /** More than one policy version is present: the groups are not comparable with each other. */
  readonly mixedPolicyVersions: boolean;
}

const BAND_COUNT = 5;

export function compareEloPredictions(cases: readonly CalibrationCase[], minSample: number = DEFAULT_MIN_CALIBRATION_SAMPLE): CalibrationReport {
  if (!Number.isInteger(minSample) || minSample < 1) throw new RangeError('minSample must be a positive integer.');
  const seen = new Set<string>();
  const grouped = new Map<string, CalibrationCase[]>();
  for (const entry of cases) {
    if (seen.has(entry.predictionId)) continue;
    seen.add(entry.predictionId);
    if (!(entry.originalPrediction >= 0 && entry.originalPrediction <= 1)) throw new RangeError('originalPrediction must be a probability.');
    const key = JSON.stringify([entry.level, entry.domain, entry.policyVersion]);
    grouped.set(key, [...(grouped.get(key) ?? []), entry]);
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
      measured: measured.length,
      bands,
      excluded: { invalidEvidence: countOf('invalid_evidence'), missingUpdate: countOf('missing_update'), notMeasurable: countOf('not_measurable') },
    };
  });
  groups.sort((left, right) => left.domain.localeCompare(right.domain) || left.level - right.level || left.policyVersion.localeCompare(right.policyVersion));

  return {
    version: ELO_CALIBRATION_VERSION,
    minSample,
    groups,
    mixedPolicyVersions: new Set(groups.map((group) => group.policyVersion)).size > 1,
  };
}

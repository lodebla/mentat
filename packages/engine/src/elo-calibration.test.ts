import { describe, expect, it } from 'vitest';
import { calibrationCaseOf, compareEloPredictions, type CalibrationCase } from './elo-calibration';
import type { EloAdministrationRow } from './elo-explanation';

let next = 0;
function made(originalPrediction: number, outcome: CalibrationCase['outcome'], extra: Partial<CalibrationCase> = {}): CalibrationCase {
  next += 1;
  return { predictionId: `p${next}`, originalPrediction, level: 2, domain: 'databases', policyVersion: 'elo-v1', outcome, ...extra };
}

describe('compareEloPredictions', () => {
  it('reports prediction, observed frequency and count per probability band', () => {
    const report = compareEloPredictions([made(0.7, 'pass'), made(0.7, 'pass'), made(0.75, 'not_pass'), made(0.65, 'pass'), made(0.1, 'not_pass')], 4);
    expect(report.groups).toHaveLength(1);
    const [group] = report.groups;
    expect(group?.measured).toBe(5);
    expect(group?.bands[3]).toMatchObject({ from: 0.6, to: 0.8, count: 4, status: 'sufficient', observedPassFrequency: 0.75 });
    expect(group?.bands[3]?.meanPrediction).toBeCloseTo(0.7, 12);
    expect(group?.bands[0]).toMatchObject({ count: 1, status: 'insufficient', observedPassFrequency: 0 });
  });

  it('declares empty bands instead of showing zero', () => {
    const band = compareEloPredictions([made(0.5, 'pass')]).groups[0]?.bands[4];
    expect(band).toEqual({ from: 0.8, to: 1, count: 0, status: 'empty', meanPrediction: null, observedPassFrequency: null });
  });

  it('puts the bounds 0, 0.2 and 1 in the right bands', () => {
    const bands = compareEloPredictions([made(0, 'pass'), made(0.2, 'pass'), made(1, 'pass')]).groups[0]?.bands.map((band) => band.count);
    expect(bands).toEqual([1, 1, 0, 0, 1]);
  });

  it('keeps invalid evidence, missing updates and unmeasurable cases apart from failures', () => {
    const report = compareEloPredictions([made(0.9, 'pass'), made(0.9, 'invalid_evidence'), made(0.9, 'missing_update'), made(0.9, 'not_measurable'), made(0.9, 'not_measurable')]);
    const [group] = report.groups;
    expect(group?.measured).toBe(1);
    expect(group?.bands[4]).toMatchObject({ count: 1, observedPassFrequency: 1 });
    expect(group?.excluded).toEqual({ invalidEvidence: 1, missingUpdate: 1, notMeasurable: 2 });
  });

  it('does not count a recalculation of the same prediction as a new trial', () => {
    const original = made(0.3, 'not_pass');
    const report = compareEloPredictions([original, { ...original, originalPrediction: 0.9, outcome: 'pass' }]);
    expect(report.groups[0]?.measured).toBe(1);
    expect(report.groups[0]?.bands[1]).toMatchObject({ count: 1, observedPassFrequency: 0 });
  });

  it('never pools levels, domains or policy versions and flags mixed policies', () => {
    const report = compareEloPredictions([
      made(0.5, 'pass'),
      made(0.5, 'pass', { level: 3 }),
      made(0.5, 'pass', { domain: 'networking' }),
      made(0.5, 'not_pass', { policyVersion: 'elo-v2' }),
    ]);
    expect(report.groups.map((group) => [group.domain, group.level, group.policyVersion, group.measured])).toEqual([
      ['databases', 2, 'elo-v1', 1],
      ['databases', 2, 'elo-v2', 1],
      ['databases', 3, 'elo-v1', 1],
      ['networking', 2, 'elo-v1', 1],
    ]);
    expect(report.mixedPolicyVersions).toBe(true);
    expect(compareEloPredictions([made(0.5, 'pass')]).mixedPolicyVersions).toBe(false);
  });

  it('reports an empty sample as such and rejects impossible probabilities', () => {
    expect(compareEloPredictions([])).toMatchObject({ groups: [], mixedPolicyVersions: false });
    expect(() => compareEloPredictions([made(1.2, 'pass')])).toThrow(RangeError);
    expect(() => compareEloPredictions([made(Number.NaN, 'pass')])).toThrow(RangeError);
  });
});

function administration(extra: Partial<EloAdministrationRow> = {}): EloAdministrationRow {
  return {
    exerciseId: 'x1', targetId: 't1', targetRevision: '1', level: 2, itemId: 'i1', itemVersion: 1, shownAt: '2026-01-01T00:00:00.000Z', difficultyBand: 'intermediate',
    itemDifficulty: { estimate: 1000, calibrated: false, itemAfter: null, itemDelta: null }, originalPrediction: 0.62,
    prediction: { predictionId: 'pred-1', predictedAt: '2026-01-01T00:00:00.000Z', learnerRating: 1000, observations: 0, guessingProbability: 0.25, policyVersion: 'elo-v1' },
    grade: 'pass', eloScore: 1, state: 'applied', predictionUsedForUpdate: null, ratingBefore: 1000, ratingAfter: 1010, delta: 10, ...extra,
  };
}

describe('calibrationCaseOf', () => {
  const context = { domain: 'databases' };

  it('takes the prediction saved before the answer, never the one an update used, and the score Elo used as the outcome', () => {
    expect(calibrationCaseOf(administration({ predictionUsedForUpdate: 0.9 }), context)).toEqual({
      predictionId: 'pred-1', originalPrediction: 0.62, level: 2, domain: 'databases', policyVersion: 'elo-v1', outcome: 'pass',
    });
    expect(calibrationCaseOf(administration({ eloScore: 0, grade: 'fail', delta: -10 }), context)?.outcome).toBe('not_pass');
  });

  it('is no case at all while the answer is not evaluated, and a missing update once there is an evidence without one', () => {
    expect(calibrationCaseOf(administration({ state: 'pending', grade: null, eloScore: null }), context)).toBeNull();
    expect(calibrationCaseOf(administration({ state: 'pending', grade: 'pass', eloScore: null }), context)?.outcome).toBe('missing_update');
  });

  it('keeps a contested or invalidated evidence invalid, a failure of the system or an empty answer unmeasurable, and an update that did not happen missing', () => {
    const skipped = (reason: string) => calibrationCaseOf(administration({ state: 'skipped', reason, eloScore: null }), context)?.outcome;
    expect(skipped('contested')).toBe('invalid_evidence');
    expect(skipped('invalidated')).toBe('invalid_evidence');
    for (const reason of ['technical_failure', 'empty', 'off_topic']) expect(skipped(reason)).toBe('not_measurable');
    for (const reason of ['duplicate', 'after_clarification', 'revision_mismatch', 'prediction_mismatch']) expect(skipped(reason)).toBe('missing_update');
  });

  it('reads a recalculation as the same trial: its figures decide the outcome, an excluded evidence leaves the sample as invalid and not as a failure', () => {
    expect(calibrationCaseOf(administration({ state: 'recalculated', recalculationOutcome: 'recalculated', recalculationId: 'r1', eloScore: 1 }), context)?.outcome).toBe('pass');
    expect(calibrationCaseOf(administration({ state: 'recalculated', recalculationOutcome: 'excluded', excludedBecause: 'contested', recalculationId: 'r1', eloScore: null }), context)?.outcome).toBe('invalid_evidence');
    expect(calibrationCaseOf(administration({ state: 'recalculated', recalculationOutcome: 'excluded', excludedBecause: 'technical_failure', recalculationId: 'r1', eloScore: null }), context)?.outcome).toBe('not_measurable');
  });
});

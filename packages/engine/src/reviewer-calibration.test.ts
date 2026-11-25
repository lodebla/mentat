import { describe, expect, it } from 'vitest';
import { reviewerCalibration, type ReviewerCalibrationPair } from './reviewer-calibration';

const pairs = (human: string, reviewer: string): ReviewerCalibrationPair[] => {
  const outcome = { P: 'pass', p: 'partial', f: 'fail' } as const;
  return [...human].map((value, index) => ({ human: outcome[value as 'P'], reviewer: outcome[reviewer[index] as 'P'] }));
};

describe('Reviewer calibration (I17)', () => {
  it('computes the quadratic weighted kappa on fail < partial < pass and the mean leniency Reviewer − human', () => {
    // Observed disagreement 1/16 against 7/16 expected by chance: 1 − 1/7.
    expect(reviewerCalibration(pairs('PPff', 'Ppff'), { minimumCases: 4 })).toEqual({ status: 'evaluable', qwk: expect.closeTo(6 / 7, 12), meanLeniency: -0.125 });
    expect(reviewerCalibration(pairs('Ppf', 'Ppf'), { minimumCases: 3 })).toEqual({ status: 'evaluable', qwk: 1, meanLeniency: 0 });
  });

  it('reads a Reviewer that passes everything as lenient and no better than chance', () => {
    const lenient = reviewerCalibration(pairs('Ppf', 'PPP'), { minimumCases: 3 });
    expect(lenient).toEqual({ status: 'evaluable', qwk: expect.closeTo(0, 12), meanLeniency: 0.5 });
  });

  it('declares too few graded cases or a single human outcome «not evaluable», never a result', () => {
    expect(reviewerCalibration([], { minimumCases: 1 })).toEqual({ status: 'not_evaluable', reason: 'too_few_cases' });
    expect(reviewerCalibration(pairs('Ppf', 'Ppf'), { minimumCases: 4 })).toEqual({ status: 'not_evaluable', reason: 'too_few_cases' });
    expect(reviewerCalibration(pairs('PPPP', 'PPPf'), { minimumCases: 4 })).toEqual({ status: 'not_evaluable', reason: 'no_outcome_variety' });
    // Variety of the Reviewer alone is not enough: the human outcomes carry the measure.
    expect(reviewerCalibration(pairs('ffff', 'Ppff'), { minimumCases: 2 })).toEqual({ status: 'not_evaluable', reason: 'no_outcome_variety' });
  });
});

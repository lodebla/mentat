import { describe, expect, it } from 'vitest';
import { integerRevision, qualityReport, type QualityReportInput } from './quality-telemetry';

const slug = { kind: 'slug', id: 'joins-t1' } as const;
const hidden = { kind: 'pseudonym', id: '4f0c2a9d0e1b47a8b3c6d5e4f3a2b1c0' } as const;
const item = { pseudonym: 'item-p1', level: 1, band: 'intermediate', type: 'multiple_choice' };
const none: QualityReportInput = {
  minimumLearners: 2, outcomes: [], measures: [], unlocks: [], rephrases: [], reports: [], verifications: [], predictions: [], poolItems: [],
};
const fact = (learner: string, factId: string) => ({ learner, factId });

describe('Quality report', () => {
  it('sends a group without project identifiers only with at least k distinct learners, keeping the others for a later report', () => {
    const report = qualityReport({
      ...none, minimumLearners: 3,
      rephrases: [
        { ...fact('a', 'r1'), choice: 'shorter' }, { ...fact('a', 'r2'), choice: 'shorter' }, { ...fact('b', 'r3'), choice: 'shorter' }, { ...fact('c', 'r4'), choice: 'shorter' },
        { ...fact('a', 'r5'), choice: 'example' }, { ...fact('b', 'r6'), choice: 'example' },
      ],
    });
    expect(report.records).toEqual([{ kind: 'rephrase_choices', choice: 'shorter', n: 4, learners: 3 }]);
    expect([...report.reported].sort()).toEqual(['r1', 'r2', 'r3', 'r4']);
    expect(report.learners).toBe(3);
  });

  it('defaults to nothing at all below the threshold, and never names a learner', () => {
    const report = qualityReport({ ...none, minimumLearners: 5, verifications: [{ ...fact('a', 'v1'), role: 'tutor', status: 'passed' }] });
    expect(report).toEqual({ records: [], reported: new Set(), learners: 0 });
  });

  it('sends the per-item and per-target records only when at least k distinct learners contributed to them, all together', () => {
    const outcomes: QualityReportInput['outcomes'] = [
      { ...fact('a', 'e1'), target: slug, targetRevision: '1', item, outcome: 'pass' },
      { ...fact('a', 'e2'), target: slug, targetRevision: '1', item, outcome: 'pass' },
      { ...fact('a', 'k1'), target: slug, targetRevision: '1', item, outcome: 'contested' },
    ];
    const alone = qualityReport({ ...none, outcomes });
    expect(alone.records).toEqual([]);
    expect(alone.reported.size).toBe(0);

    const together = qualityReport({ ...none, outcomes: [...outcomes, { ...fact('b', 'e3'), target: hidden, targetRevision: '2', item: { ...item, pseudonym: 'item-p2' }, outcome: 'fail' }] });
    expect(together.records).toEqual([
      { kind: 'exercise_outcomes', target: slug, targetRevision: 1, itemPseudonym: 'item-p1', level: 1, band: 'intermediate', type: 'multiple_choice', pass: 2, partial: 0, fail: 0, contested: 1 },
      { kind: 'exercise_outcomes', target: hidden, targetRevision: 2, itemPseudonym: 'item-p2', level: 1, band: 'intermediate', type: 'multiple_choice', pass: 0, partial: 0, fail: 1, contested: 0 },
    ]);
    expect([...together.reported].sort()).toEqual(['e1', 'e2', 'e3', 'k1']);
    expect(together.learners).toBe(2);
  });

  it('sends a revision only as a whole number', () => {
    expect(integerRevision('3')).toBe(3);
    expect(integerRevision('rev-privata')).toBeNull();
    const report = qualityReport({ ...none, minimumLearners: 1, measures: [{ ...fact('a', 'm1'), target: slug, targetRevision: 'bozza', fact: 'learned' }] });
    expect(report.records).toEqual([{ kind: 'learning_measures', target: slug, targetRevision: null, attempts: 0, recallSuccess: 0, recallFailure: 0, targetsLearned: 1 }]);
  });

  it('compares predictions and outcomes per level and band across learners only, never one learner\'s prediction', () => {
    const prediction = (learner: string, factId: string, originalPrediction: number, outcome: 'pass' | 'not_pass') =>
      ({ ...fact(learner, factId), level: 1 as const, policyVersion: 'elo-v1', originalPrediction, outcome });
    const report = qualityReport({ ...none, predictions: [
      prediction('a', 'p1', 0.7, 'pass'), prediction('b', 'p2', 0.75, 'not_pass'),
      // Alone in its band: it would be one learner's exact prediction.
      prediction('a', 'p3', 0.1, 'not_pass'),
    ] });
    expect(report.records).toEqual([{ kind: 'prediction_comparison', level: 1, policyVersion: 'elo-v1', bucket: { from: 0.6, to: 0.8 }, sampleSize: 2, learners: 2,
      meanPrediction: expect.closeTo(0.725), observedPassRate: 0.5 }]);
    expect([...report.reported].sort()).toEqual(['p1', 'p2']);
  });

  it('counts unlocks, reports and verifications across learners; a pool item keeps its retirement, replacement, stops and signals with sizes', () => {
    const report = qualityReport({
      ...none,
      unlocks: [{ ...fact('a', 'u1'), reason: 'learner_request' }, { ...fact('b', 'u2'), reason: 'learner_request' }],
      reports: [{ ...fact('a', 'a1'), artifactType: 'diagram', reason: 'wrong' }, { ...fact('b', 'a2'), artifactType: 'diagram', reason: 'not_working' }],
      verifications: [{ ...fact('a', 'v1'), role: 'tutor', status: 'passed' }, { ...fact('b', 'v2'), role: 'tutor', status: 'passed' }],
      measures: [
        { ...fact('a', 'e1'), target: slug, targetRevision: '1', fact: 'attempt', recall: 'success' }, { ...fact('b', 'e2'), target: slug, targetRevision: '1', fact: 'attempt', recall: null },
        { ...fact('a', 'l1'), target: slug, targetRevision: '1', fact: 'learned' },
      ],
      poolItems: [{ ...fact('b', 'x1'), target: hidden, targetRevision: '1', item, retirementReason: 'contested', replacementOutcome: 'keep', targetReviewStops: 0, signals: [{ kind: 'evidences', n: 3 }] }],
    });
    expect(report.records).toEqual([
      { kind: 'conditional_unlocks', unlockReason: 'learner_request', n: 2, learners: 2 },
      { kind: 'artifact_reports', artifactType: 'diagram', wrong: 1, notWorking: 1, learners: 2 },
      { kind: 'model_verifications', role: 'tutor', status: 'passed', n: 2, learners: 2 },
      { kind: 'learning_measures', target: slug, targetRevision: 1, attempts: 2, recallSuccess: 1, recallFailure: 0, targetsLearned: 1 },
      { kind: 'pool_item', itemPseudonym: 'item-p1', target: hidden, targetRevision: 1, level: 1, band: 'intermediate', type: 'multiple_choice',
        retirementReason: 'contested', replacementOutcome: 'keep', targetReviewStops: 0, signals: [{ kind: 'evidences', n: 3 }] },
    ]);
    expect(report.learners).toBe(2);
    expect(JSON.stringify(report.records)).not.toMatch(/"(a|b|copyId|learner|account)"/);
  });
});

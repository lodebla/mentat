import { describe, expect, it } from 'vitest';
import { integerRevision, qualityRecords, type QualityFacts } from './quality-telemetry';

const slug = { kind: 'slug', id: 'joins-t1' } as const;
const hidden = { kind: 'pseudonym', id: '4f0c2a9d0e1b47a8b3c6d5e4f3a2b1c0' } as const;
const item = { pseudonym: 'item-p1', level: 1, band: 'intermediate', type: 'multiple_choice' };
const none: QualityFacts = { outcomes: [], measures: [], unlocks: [], rephrases: [], reports: [], verifications: [], predictions: [], poolItems: [] };
const prediction = (predictionId: string, originalPrediction: number, outcome: 'pass' | 'not_pass' | 'invalid_evidence') =>
  ({ predictionId, originalPrediction, level: 1 as const, domain: 'Argomento privato', policyVersion: 'elo-v1', reviewerVersion: 'modello-privato', outcome });

describe('Quality aggregates', () => {
  it('counts outcomes and contestations per target, revision and item, with level, band and type', () => {
    const records = qualityRecords({ ...none, outcomes: [
      { target: slug, targetRevision: '1', item, outcome: 'pass' }, { target: slug, targetRevision: '1', item, outcome: 'pass' },
      { target: slug, targetRevision: '1', item, outcome: 'contested' }, { target: hidden, targetRevision: '2', item: { ...item, pseudonym: 'item-p2' }, outcome: 'fail' },
    ] });
    expect(records).toEqual([
      { kind: 'exercise_outcomes', target: slug, targetRevision: 1, itemPseudonym: 'item-p1', level: 1, band: 'intermediate', type: 'multiple_choice', pass: 2, partial: 0, fail: 0, contested: 1 },
      { kind: 'exercise_outcomes', target: hidden, targetRevision: 2, itemPseudonym: 'item-p2', level: 1, band: 'intermediate', type: 'multiple_choice', pass: 0, partial: 0, fail: 1, contested: 0 },
    ]);
  });

  it('sends a revision only as a whole number', () => {
    expect(integerRevision('3')).toBe(3);
    expect(integerRevision('rev-privata')).toBeNull();
    expect(qualityRecords({ ...none, unlocks: [{ target: slug, targetRevision: 'bozza', reason: 'learner_request' }] }))
      .toEqual([{ kind: 'conditional_unlocks', target: slug, targetRevision: null, unlockReason: 'learner_request', n: 1 }]);
  });

  it('compares predictions and outcomes per level and band, without the domain, the reviewer or any single prediction id', () => {
    const records = qualityRecords({ ...none, predictions: [prediction('a', 0.7, 'pass'), prediction('b', 0.75, 'not_pass'), prediction('c', 0.1, 'invalid_evidence')] });
    expect(records).toEqual([{ kind: 'prediction_comparison', level: 1, policyVersion: 'elo-v1', bucket: { from: 0.6, to: 0.8 }, sampleSize: 2, meanPrediction: expect.closeTo(0.725), observedPassRate: 0.5 }]);
    expect(JSON.stringify(records)).not.toMatch(/Argomento privato|modello-privato|"a"|"b"/);
  });

  it('counts choices, reports, verifications and learning measures; a pool item keeps its retirement, replacement, stops and signals with sizes', () => {
    const records = qualityRecords({
      ...none,
      rephrases: [{ choice: 'shorter' }, { choice: 'shorter' }, { choice: 'example' }],
      reports: [{ artifactType: 'diagram', reason: 'wrong' }, { artifactType: 'diagram', reason: 'not_working' }],
      verifications: [{ role: 'tutor', status: 'passed' }],
      measures: [{ target: slug, targetRevision: '1', fact: 'attempt', recall: 'success' }, { target: slug, targetRevision: '1', fact: 'attempt', recall: null }, { target: slug, targetRevision: '1', fact: 'learned' }],
      poolItems: [{ target: hidden, targetRevision: '1', item, retirementReason: 'contested', replacementOutcome: 'keep', targetReviewStops: 0, signals: [{ kind: 'evidences', n: 3 }] }],
    });
    expect(records).toEqual([
      { kind: 'learning_measures', target: slug, targetRevision: 1, attempts: 2, recallSuccess: 1, recallFailure: 0, targetsLearned: 1 },
      { kind: 'rephrase_choices', choice: 'shorter', n: 2 },
      { kind: 'rephrase_choices', choice: 'example', n: 1 },
      { kind: 'artifact_reports', artifactType: 'diagram', wrong: 1, notWorking: 1 },
      { kind: 'model_verifications', role: 'tutor', status: 'passed', n: 1 },
      { kind: 'pool_item', itemPseudonym: 'item-p1', target: hidden, targetRevision: 1, level: 1, band: 'intermediate', type: 'multiple_choice',
        retirementReason: 'contested', replacementOutcome: 'keep', targetReviewStops: 0, signals: [{ kind: 'evidences', n: 3 }] },
    ]);
  });
});

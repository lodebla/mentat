import { describe, expect, it } from 'vitest';

import { applyEloUpdate, calculateEloPrediction, ELO_PRIOR, explainEloAdministration, eloRatingStatus, recalculateElo } from './index.js';
import type { EloAdministrationFact, EloRatingState, Evidence, EvidenceVerdict, ExerciseItem } from './index.js';

const item: ExerciseItem = {
  itemId: 'item-1', knowledgeTarget: 't1', targetRevision: 1, difficultyBand: 'intermediate', memoryMeasurement: 'none', level: 1, type: 'multiple_choice',
  prompt: 'Quale?', options: [{ id: 'o1', text: 'A', correct: true }, { id: 'o2', text: 'B', correct: false }], estimatedDurationSeconds: 20, version: 1, status: 'validated',
};

function evidence(id: string, verdict: EvidenceVerdict): Evidence {
  return {
    id, administrationId: `administration-${id}`, poolItemId: item.itemId, poolItemVersion: '1', targetId: 't1', targetRevision: '1', snapshotId: null, level: 1,
    administrationType: 'exercise', response: 'r', verdict, answeredAt: '2026-01-01T00:01:00.000Z', recordedAt: '2026-01-01T00:02:00.000Z', sequence: 1,
    afterClarification: false, perceivedDifficulty: null, reviewerVersion: null, engineVersion: 'exercise-v1', policyVersion: 'exercise-policy-v1',
  };
}
const state = (rating: number, observations: number): EloRatingState => ({ targetId: 't1', targetRevision: 1, level: 1, rating, observations });
const prediction = (rating?: number, observations = 0) => calculateEloPrediction({ predictionId: 'p1', predictedAt: '2026-01-01T00:00:00.000Z', item, difficultyBand: 'intermediate', ...(rating === undefined ? {} : { ratingState: state(rating, observations) }) });
const base = { exerciseId: 'e1', targetId: 't1', targetRevision: '1', level: 1 as const, itemId: 'item-1', itemVersion: 1, shownAt: '2026-01-01T00:00:00.000Z' };

describe('Elo explained by administration', () => {
  it('declares a rating initial or poorly observed instead of presenting the prior as measured', () => {
    expect(eloRatingStatus(0)).toBe('initial_estimate');
    expect(eloRatingStatus(1)).toBe('poorly_observed');
    expect(eloRatingStatus(9)).toBe('poorly_observed');
    expect(eloRatingStatus(10)).toBe('observed');
  });

  it('shows a prediction not yet applied as pending, with the item difficulty as an uncalibrated initial estimate', () => {
    const row = explainEloAdministration({ ...base, prediction: prediction(), evidence: null, update: null, recalculation: null });
    expect(row).toMatchObject({ state: 'pending', originalPrediction: prediction().predictedValue, grade: null, eloScore: null, itemDifficulty: { estimate: 1000, calibrated: false, itemDelta: null, itemAfter: null } });
    expect(row).not.toHaveProperty('ratingBefore');
    expect(row).not.toHaveProperty('delta');
  });

  it('rebuilds an applied update from its administration: grade, score, rating before and after, signed delta', () => {
    const original = prediction();
    const update = applyEloUpdate({ prediction: original, evidence: evidence('v1', 'pass'), validity: 'active', currentTargetRevision: 1, updatedAt: '2026-01-01T00:02:00.000Z' });
    const row = explainEloAdministration({ ...base, prediction: original, evidence: { id: 'v1', verdict: 'pass' }, update, recalculation: null });
    expect(row).toMatchObject({ state: 'applied', grade: 'pass', eloScore: 1, ratingBefore: ELO_PRIOR, originalPrediction: original.predictedValue, predictionUsedForUpdate: null });
    expect(row.delta).toBeGreaterThan(0);
    expect(row.ratingAfter! - row.ratingBefore!).toBeCloseTo(row.delta!, 9);
    const failed = applyEloUpdate({ prediction: original, evidence: evidence('v2', 'fail'), validity: 'active', currentTargetRevision: 1, updatedAt: '2026-01-01T00:02:00.000Z' });
    expect(explainEloAdministration({ ...base, prediction: original, evidence: { id: 'v2', verdict: 'fail' }, update: failed, recalculation: null }).delta).toBeLessThan(0);
  });

  it('keeps the prediction used for the update apart from the original when the state changed before applying', () => {
    const original = prediction();
    // Another answer moved the rating of the target and level while this administration was open.
    const update = applyEloUpdate({ prediction: original, evidence: evidence('v1', 'pass'), validity: 'active', currentTargetRevision: 1, updatedAt: '2026-01-01T00:02:00.000Z', ratingState: state(1100, 2) });
    const row = explainEloAdministration({ ...base, prediction: original, evidence: { id: 'v1', verdict: 'pass' }, update, recalculation: null });
    expect(row.originalPrediction).toBe(original.predictedValue);
    expect(row.predictionUsedForUpdate).toBe(update.predictionUsedForUpdate!.predictedValue);
    expect(row.predictionUsedForUpdate).not.toBe(row.originalPrediction);
    expect(row.ratingBefore).toBe(1100);
  });

  it('exposes why an update was skipped, with no rating movement', () => {
    const original = prediction();
    const update = applyEloUpdate({ prediction: original, evidence: evidence('v1', 'empty'), validity: 'active', currentTargetRevision: 1, updatedAt: '2026-01-01T00:02:00.000Z' });
    const row = explainEloAdministration({ ...base, prediction: original, evidence: null, update, recalculation: null });
    expect(row).toMatchObject({ state: 'skipped', reason: 'empty', grade: 'empty', eloScore: null, delta: 0 });
  });

  it('shows a recalculation with its reason and id, keeping the update first applied beside it', () => {
    const original = prediction();
    const applied = applyEloUpdate({ prediction: original, evidence: evidence('v1', 'pass'), validity: 'active', currentTargetRevision: 1, updatedAt: '2026-01-01T00:02:00.000Z' });
    const result = recalculateElo({ recalculationId: 'r1', reason: 'evidence_excluded', recalculatedAt: '2026-01-02T00:00:00.000Z', targetId: 't1', targetRevision: 1, level: 1, observations: [{ prediction: original, evidence: evidence('v1', 'pass'), validity: 'contested' }] });
    const row = explainEloAdministration({ ...base, prediction: original, evidence: { id: 'v1', verdict: 'pass' }, update: applied, recalculation: { recalculationId: 'r1', reason: 'evidence_excluded', recalculatedAt: '2026-01-02T00:00:00.000Z', update: result.updates[0]! } });
    expect(row).toMatchObject({ state: 'recalculated', reason: 'evidence_excluded', recalculationId: 'r1', recalculationOutcome: 'excluded', excludedBecause: 'contested', originalPrediction: original.predictedValue, original: { state: 'applied', ratingBefore: ELO_PRIOR } });
    expect(row.original!.delta).toBeGreaterThan(0);
    expect(row.delta).toBe(0);
  });
});

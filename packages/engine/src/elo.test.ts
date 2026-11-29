import { describe, expect, it } from 'vitest';

import { applyEloUpdate, calculateEloPrediction, recalculateElo } from './index.js';
import type { EloDifficultyBand, EloPrediction, Evidence, EvidenceVerdict, ExerciseItem } from './index.js';

const openItem: ExerciseItem = {
  itemId: 'target/L2/001',
  knowledgeTarget: 'target',
  targetRevision: 1,
  difficultyBand: 'intermediate',
  memoryMeasurement: 'none',
  level: 2,
  type: 'open_short',
  prompt: 'Spiega il principio.',
  estimatedDurationSeconds: 60,
  referenceAnswer: 'La risposta di riferimento.',
  evaluation: { criteria: [{ id: 'c1', text: 'Primo criterio' }, { id: 'c2', text: 'Secondo criterio' }] },
  version: 1,
  status: 'validated',
};

function predict(item: ExerciseItem, difficultyBand: EloDifficultyBand) {
  return calculateEloPrediction({
    predictionId: 'prediction-1',
    predictedAt: '2026-01-01T00:00:00.000Z',
    item,
    difficultyBand,
    ratingState: {
      targetId: item.knowledgeTarget,
      targetRevision: item.targetRevision,
      level: item.level,
      rating: 1000,
      observations: 0,
    },
  });
}
function makeMultipleChoice(correctOptionCount: number): ExerciseItem {
  return {
    itemId: 'target/L1/001',
    knowledgeTarget: 'target',
    targetRevision: 1,
    difficultyBand: 'intermediate',
    memoryMeasurement: 'none',
    level: 1,
    type: 'multiple_choice',
    prompt: 'Scegli la risposta corretta.',
    options: Array.from({ length: 4 }, (_, index) => ({
      id: `o${index + 1}`,
      text: `Opzione ${index + 1}`,
      correct: index < correctOptionCount,
    })),
    estimatedDurationSeconds: 20,
    version: 1,
    status: 'validated',
  };
}

const trueFalseItem: ExerciseItem = {
  itemId: 'target/L1/002',
  knowledgeTarget: 'target',
  targetRevision: 1,
  difficultyBand: 'intermediate',
  memoryMeasurement: 'none',
  level: 1,
  type: 'true_false',
  prompt: 'La frase è vera?',
  options: [
    { id: 'true', text: 'Vero', correct: true },
    { id: 'false', text: 'Falso', correct: false },
  ],
  estimatedDurationSeconds: 20,
  version: 1,
  status: 'validated',
};

function makeCompletion(spaceCount: number, withOptions: boolean): ExerciseItem {
  return {
    itemId: `target/L1/completion-${spaceCount}-${withOptions}`,
    knowledgeTarget: 'target',
    targetRevision: 1,
    difficultyBand: 'intermediate',
    memoryMeasurement: 'none',
    level: 1,
    type: 'completion',
    prompt: 'Completa la frase.',
    ordered: true,
    spaces: Array.from({ length: spaceCount }, (_, index) => ({
      id: `s${index + 1}`,
      acceptedAnswers: [`Opzione corretta ${index + 1}`],
      ...(withOptions ? {
        options: [
          { id: `correct-${index + 1}`, text: `Opzione corretta ${index + 1}` },
          { id: `wrong-a-${index + 1}`, text: `Opzione errata A ${index + 1}` },
          { id: `wrong-b-${index + 1}`, text: `Opzione errata B ${index + 1}` },
        ],
      } : {}),
    })),
    estimatedDurationSeconds: 20,
    version: 1,
    status: 'validated',
  };
}

const matchingItem: ExerciseItem = {
  itemId: 'target/L1/matching',
  knowledgeTarget: 'target',
  targetRevision: 1,
  difficultyBand: 'intermediate',
  memoryMeasurement: 'none',
  level: 1,
  type: 'matching',
  prompt: 'Abbina i concetti.',
  leftItems: [
    { id: 'l1', text: 'A', correctOptionId: 'r1' },
    { id: 'l2', text: 'B', correctOptionId: 'r2' },
    { id: 'l3', text: 'C', correctOptionId: 'r3' },
  ],
  rightOptions: [
    { id: 'r1', text: 'A' },
    { id: 'r2', text: 'B' },
    { id: 'r3', text: 'C' },
    { id: 'r4', text: 'Distrattore' },
  ],
  estimatedDurationSeconds: 30,
  version: 1,
  status: 'validated',
};

function predictWith(item: ExerciseItem, difficultyBand: EloDifficultyBand, ratingState?: {
  readonly targetId: string;
  readonly targetRevision: number;
  readonly level: 1 | 2 | 3;
  readonly rating: number;
  readonly observations: number;
}) {
  return calculateEloPrediction({
    predictionId: 'prediction-1',
    predictedAt: '2026-01-01T00:00:00.000Z',
    item,
    difficultyBand,
    ...(ratingState ? { ratingState } : {}),
  });
}

describe('Elo guessing correction', () => {
  it.each([
    ['single choice', makeMultipleChoice(1), 1 / 4],
    ['true/false', trueFalseItem, 1 / 2],
    ['one completion space with options', makeCompletion(1, true), 1 / 3],
    ['open answer', openItem, 0],
    ['multiple-answer choice', makeMultipleChoice(2), 0],
    ['matching', matchingItem, 0],
    ['multiple completion spaces', makeCompletion(2, true), 0],
    ['one completion space without options', makeCompletion(1, false), 0],
  ] as const)('%s uses its fixed guessing correction', (_format, item, guessingProbability) => {
    expect(predict(item, 'intermediate').guessingProbability).toBe(guessingProbability);
  });
});

describe('Elo revision priors', () => {
  it('matches an integer example revision to the same roadmap string revision', () => {
    const prediction = predictWith({ ...openItem, targetRevision: '1' }, 'intermediate', {
      targetId: 'target', targetRevision: 1, level: 2, rating: 1250, observations: 3,
    });
    expect(prediction.learnerRatingAtPrediction).toBe(1250);
    expect(prediction.observationsAtPrediction).toBe(3);
  });

  it('starts a new target revision at the prior with no observations', () => {
    const nextRevision = { ...openItem, targetRevision: 2 };
    const prediction = predictWith(nextRevision, 'intermediate', {
      targetId: 'target',
      targetRevision: 1,
      level: 2,
      rating: 1327.125,
      observations: 4,
    });

    expect(prediction.learnerRatingAtPrediction).toBe(1000);
    expect(prediction.observationsAtPrediction).toBe(0);
  });
});

describe('elo-v1 prediction', () => {
  it.each([
    { difficultyBand: 'easy', difficulty: 800, probability: 0.7597469266479578 },
    { difficultyBand: 'intermediate', difficulty: 1000, probability: 0.5 },
    { difficultyBand: 'difficult', difficulty: 1200, probability: 0.2402530733520421 },
  ] as const)(
    'uses the approved $difficulty Elo difficulty and predicts $probability for an open answer',
    ({ difficultyBand, difficulty, probability }) => {
      const prediction = predict(openItem, difficultyBand);

      expect(prediction.predictedValue).toBeCloseTo(probability, 12);
      expect(prediction.guessingProbability).toBe(0);
      expect(prediction.learnerRatingAtPrediction).toBe(1000);
      expect(prediction.itemDifficultyAtPrediction).toBe(difficulty);
      expect(prediction.parameters).toEqual({ prior: 1000, scale: 400, learnerK: 64, itemK: 0 });
      expect(prediction.policyVersion).toBe('elo-v1');
      expect(prediction.scoreMappingVersion).toBe('full-pass-v1');
    },
  );
});
function evidenceFor(prediction: EloPrediction, id: string, verdict: EvidenceVerdict): Evidence {
  return {
    id,
    administrationId: `administration-${id}`,
    poolItemId: prediction.itemId,
    poolItemVersion: String(prediction.itemVersion),
    targetId: prediction.targetId,
    targetRevision: String(prediction.targetRevision),
    snapshotId: null,
    level: prediction.level,
    administrationType: 'exercise',
    response: 'Risposta del learner',
    verdict,
    answeredAt: '2026-01-01T00:01:00.000Z',
    recordedAt: '2026-01-01T00:02:00.000Z',
    sequence: 1,
    afterClarification: false,
    perceivedDifficulty: null,
    reviewerVersion: null,
    engineVersion: 'exercise-v1',
    policyVersion: 'exercise-policy-v1',
  };
}

describe('elo-v1 updates', () => {
  it('matches numeric and string representations of the same target revision', () => {
    const prediction = predict(openItem, 'intermediate');
    const update = applyEloUpdate({
      prediction, evidence: evidenceFor(prediction, 'same-revision', 'pass'), validity: 'active',
      currentTargetRevision: '1', updatedAt: '2026-01-01T00:02:00.000Z',
    });
    expect(update.updateStatus).toBe('applied');
  });

  it.each([
    { difficultyBand: 'easy', verdict: 'pass', expectedDelta: 15.376196694530698 },
    { difficultyBand: 'easy', verdict: 'partial', expectedDelta: -48.6238033054693 },
    { difficultyBand: 'intermediate', verdict: 'pass', expectedDelta: 32 },
    { difficultyBand: 'intermediate', verdict: 'fail', expectedDelta: -32 },
    { difficultyBand: 'difficult', verdict: 'pass', expectedDelta: 48.6238033054693 },
    { difficultyBand: 'difficult', verdict: 'dont_know', expectedDelta: -15.376196694530698 },
  ] as const)(
    'applies full-pass-v1 for $verdict at $difficultyBand difficulty',
    ({ difficultyBand, verdict, expectedDelta }) => {
      const prediction = predict(openItem, difficultyBand);
      const update = applyEloUpdate({
        prediction,
        evidence: evidenceFor(prediction, `${difficultyBand}-${verdict}`, verdict),
        validity: 'active',
        currentTargetRevision: 1,
        updatedAt: '2026-01-01T00:02:00.000Z',
      });

      expect(update.updateStatus).toBe('applied');
      expect(update.outcome).toBe(verdict);
      expect(update.observedScore).toBe(verdict === 'pass' ? 1 : 0);
      expect(update.learnerRatingBefore).toBe(1000);
      expect(update.learnerDelta).toBeCloseTo(expectedDelta, 12);
      expect(update.learnerRatingAfter).toBeCloseTo(1000 + expectedDelta, 12);
      expect(update.itemDifficultyBefore).toBe(prediction.itemDifficultyAtPrediction);
      expect(update.itemDifficultyAfter).toBeNull();
      expect(update.itemDelta).toBeNull();
      expect(update.parameters).toEqual({ prior: 1000, scale: 400, learnerK: 64, itemK: 0 });
      expect(update.eloPolicyVersion).toBe('elo-v1');
      expect(update.scoreMappingVersion).toBe('full-pass-v1');
    },
  );

  it.each([
    ['pass', 1, 24],
    ['partial', 0, -40],
  ] as const)('applies the single-choice guessing correction for %s', (verdict, score, delta) => {
    const item = makeMultipleChoice(1);
    const prediction = predict(item, 'intermediate');
    const update = applyEloUpdate({
      prediction,
      evidence: evidenceFor(prediction, `four-options-${verdict}`, verdict),
      validity: 'active',
      currentTargetRevision: 1,
      updatedAt: '2026-01-01T00:02:00.000Z',
    });

    expect(prediction.predictedValue).toBe(0.625);
    expect(update.observedScore).toBe(score);
    expect(update.learnerDelta).toBe(delta);
  });
});
describe('skipped Elo updates', () => {
  it.each([
    {
      reason: 'technical_failure',
      verdict: 'technical_failure',
      validity: 'active',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'empty',
      verdict: 'empty',
      validity: 'active',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'off_topic',
      verdict: 'off_topic',
      validity: 'active',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'contested',
      verdict: 'pass',
      validity: 'contested',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'invalidated',
      verdict: 'pass',
      validity: 'invalidated',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'after_clarification',
      verdict: 'pass',
      validity: 'active',
      currentTargetRevision: 1,
      afterClarification: true,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'revision_mismatch',
      verdict: 'pass',
      validity: 'active',
      currentTargetRevision: 2,
      afterClarification: false,
      appliedEvidenceIds: new Set<string>(),
    },
    {
      reason: 'duplicate',
      verdict: 'pass',
      validity: 'active',
      currentTargetRevision: 1,
      afterClarification: false,
      appliedEvidenceIds: new Set(['excluded']),
    },
  ] as const)(
    'skips $reason without changing the rating state',
    ({ reason, verdict, validity, currentTargetRevision, afterClarification, appliedEvidenceIds }) => {
      const prediction = predict(openItem, 'intermediate');
      const originalPrediction = structuredClone(prediction);
      const evidence = { ...evidenceFor(prediction, 'excluded', verdict), afterClarification };
      const state = {
        targetId: 'target',
        targetRevision: 1,
        level: 2 as const,
        rating: 1075.5,
        observations: 3,
      };
      const update = applyEloUpdate({
        prediction,
        evidence,
        validity,
        currentTargetRevision,
        updatedAt: '2026-01-01T00:02:00.000Z',
        ratingState: state,
        appliedEvidenceIds,
      });

      expect(update.updateStatus).toBe('skipped');
      expect(update.reason).toBe(reason);
      expect(update.observedScore).toBeNull();
      expect(update.learnerRatingBefore).toBe(1075.5);
      expect(update.learnerRatingAfter).toBe(1075.5);
      expect(update.learnerDelta).toBe(0);
      expect(update.state).toBe(state);
      expect(update.eloPolicyVersion).toBe('elo-v1');
      expect(update.scoreMappingVersion).toBe('full-pass-v1');
      expect(update.prediction).toEqual(originalPrediction);
      expect(prediction).toEqual(originalPrediction);
    },
  );

  it('does not apply an evidence delta twice', () => {
    const prediction = predict(openItem, 'intermediate');
    const evidence = evidenceFor(prediction, 'evidence-1', 'pass');
    const applied = applyEloUpdate({
      prediction,
      evidence,
      validity: 'active',
      currentTargetRevision: 1,
      updatedAt: '2026-01-01T00:02:00.000Z',
    });
    const duplicate = applyEloUpdate({
      prediction,
      evidence,
      validity: 'active',
      currentTargetRevision: 1,
      updatedAt: '2026-01-01T00:03:00.000Z',
      ratingState: applied.state ?? undefined,
      appliedEvidenceIds: new Set(['evidence-1']),
    });

    expect(applied.learnerDelta).toBe(32);
    expect(duplicate.updateStatus).toBe('skipped');
    expect(duplicate.reason).toBe('duplicate');
    expect(duplicate.learnerRatingBefore).toBe(1032);
    expect(duplicate.learnerRatingAfter).toBe(1032);
    expect(duplicate.learnerDelta).toBe(0);
    expect(duplicate.state).toBe(applied.state);
  });
});

describe('Elo updates with a newer rating state', () => {
  it('keeps the original prediction and records the probability actually used', () => {
    const prediction = predict(openItem, 'intermediate');
    const state = {
      targetId: 'target',
      targetRevision: 1,
      level: 2 as const,
      rating: 1200.25,
      observations: 4,
    };
    const update = applyEloUpdate({
      prediction,
      evidence: evidenceFor(prediction, 'evidence-after-state-change', 'pass'),
      validity: 'active',
      currentTargetRevision: 1,
      updatedAt: '2026-01-01T00:02:00.000Z',
      ratingState: state,
    });

    expect(update.prediction).toBe(prediction);
    expect(update.prediction.predictedValue).toBe(0.5);
    expect(update.predictionUsedForUpdate).toMatchObject({
      sourcePredictionId: prediction.predictionId,
      predictedAt: '2026-01-01T00:02:00.000Z',
      predictedValue: 0.7600095124399099,
      learnerRatingAtPrediction: 1200.25,
    });
    expect(update.learnerDelta).toBeCloseTo(15.359391203845767, 12);
    expect(update.state?.observations).toBe(5);
    expect(update.state?.rating).toBeCloseTo(1215.6093912038458, 12);
  });
});
describe('chronological Elo recalculation', () => {
  it('replays after an exclusion while preserving each original prediction', () => {
    const firstPrediction = predict(openItem, 'intermediate');
    const firstEvidence = {
      ...evidenceFor(firstPrediction, 'evidence-excluded', 'pass'),
      answeredAt: '2026-01-01T00:01:00.000Z',
      sequence: 1,
    };
    const secondPrediction = calculateEloPrediction({
      predictionId: 'prediction-second',
      predictedAt: '2026-01-01T00:01:30.000Z',
      item: openItem,
      difficultyBand: 'intermediate',
      ratingState: {
        targetId: 'target',
        targetRevision: 1,
        level: 2,
        rating: 1032,
        observations: 1,
      },
    });
    const secondEvidence = {
      ...evidenceFor(secondPrediction, 'evidence-retained', 'pass'),
      answeredAt: '2026-01-01T00:02:00.000Z',
      sequence: 2,
    };
    const originalPredictionValue = secondPrediction.predictedValue;

    const recalculation = recalculateElo({
      recalculationId: 'recalculation-1',
      reason: 'evidence_excluded',
      recalculatedAt: '2026-01-02T00:00:00.000Z',
      targetId: 'target',
      targetRevision: 1,
      level: 2,
      observations: [
        { prediction: secondPrediction, evidence: secondEvidence, validity: 'active' },
        { prediction: firstPrediction, evidence: firstEvidence, validity: 'contested' },
      ],
    });

    expect(recalculation.recalculationId).toBe('recalculation-1');
    expect(recalculation.updates.map(({ evidenceId }) => evidenceId)).toEqual([
      'evidence-excluded',
      'evidence-retained',
    ]);
    expect(recalculation.updates[0]).toMatchObject({
      updateStatus: 'skipped',
      reason: 'contested',
      recalculationId: 'recalculation-1',
    });
    expect(recalculation.updates[1]).toMatchObject({
      evidenceId: 'evidence-retained',
      prediction: secondPrediction,
      updateStatus: 'recalculated',
      reason: 'evidence_excluded',
      recalculationId: 'recalculation-1',
      learnerRatingBefore: 1000,
      learnerRatingAfter: 1032,
      learnerDelta: 32,
    });
    expect(recalculation.updates[1]?.predictionUsedForUpdate).toMatchObject({
      sourcePredictionId: 'prediction-second',
      learnerRatingAtPrediction: 1000,
      predictedValue: 0.5,
    });
    expect(secondPrediction.predictedValue).toBe(originalPredictionValue);
    expect(recalculation.state).toEqual({
      targetId: 'target',
      targetRevision: 1,
      level: 2,
      rating: 1032,
      observations: 1,
    });
  });
});

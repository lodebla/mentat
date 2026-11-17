import { describe, expect, it } from 'vitest';
import { calculateEloPrediction, scoreClosedAnswer, validateExerciseItem } from './index.js';

const item = {
  itemId: 'e08', knowledgeTarget: 'joins', targetRevision: '1', memoryMeasurement: 'none',
  difficultyBand: 'intermediate', level: 1, type: 'multiple_choice', prompt: 'Quali join?',
  options: [{ id: 'left', text: 'LEFT JOIN', correct: true }, { id: 'full', text: 'FULL OUTER JOIN', correct: true }, { id: 'inner', text: 'INNER JOIN', correct: false }],
  estimatedDurationSeconds: 45, version: 1, status: 'validated',
};

describe('E08 multiple-answer pure engine', () => {
  it.each([
    { wrong: 1, outcome: 'partial', criteria: [{ id: 'left', met: true }, { id: 'full', met: false }] },
    { wrong: 2, outcome: 'fail', criteria: [{ id: 'left', met: false }, { id: 'full', met: false }] },
    { wrong: 5, outcome: 'fail', criteria: [{ id: 'left', met: false }, { id: 'full', met: false }] },
  ])('scores all selections with $wrong distractors without extra constraints', ({ wrong, outcome, criteria }) => {
    const options = [...item.options, ...Array.from({ length: wrong - 1 }, (_, index) => ({ id: `wrong-${index}`, text: `Distrattore ${index}`, correct: false }))];
    const candidate = { ...item, options };
    expect(validateExerciseItem(candidate).valid).toBe(true);
    const answer = { type: 'multiple_choice', selectedOptionIds: options.map(({ id }) => id) };
    const before = JSON.stringify({ candidate, answer });
    const result = scoreClosedAnswer(candidate, answer);
    expect(result).toMatchObject({ status: 'scored', outcome, criteria,
      detail: { incorrectSelectedOptionIds: options.filter(({ correct }) => !correct).map(({ id }) => id) },
      closedScorerVersion: 'closed-scorer-v1' });
    expect(scoreClosedAnswer(candidate, answer)).toEqual(result);
    expect(JSON.stringify({ candidate, answer })).toBe(before);
  });

  it('accepts partial selections and rejects empty, duplicate or unknown stable IDs', () => {
    expect(scoreClosedAnswer(item, { type: 'multiple_choice', selectedOptionIds: ['full'] })).toMatchObject({ status: 'scored', outcome: 'partial' });
    for (const selectedOptionIds of [[], ['left', 'left'], ['unknown']]) {
      expect(scoreClosedAnswer(item, { type: 'multiple_choice', selectedOptionIds })).toMatchObject({ status: 'invalid_answer' });
    }
  });

  it('keeps guessing at zero with the prediction time supplied by the caller', () => {
    const validation = validateExerciseItem(item);
    if (!validation.valid) throw new Error(validation.errors.join('; '));
    const input = { predictionId: 'e08-prediction', predictedAt: '2026-11-17T10:00:00.000Z', item: validation.item, difficultyBand: 'intermediate' as const };
    const prediction = calculateEloPrediction(input);
    expect(prediction).toMatchObject({ guessingProbability: 0, predictedAt: input.predictedAt });
    expect(calculateEloPrediction(input)).toEqual(prediction);
  });
});

import { describe, expect, it } from 'vitest';
import { atSubmission, closeDifficulty, reportedConfidence, sampleQuestion } from './self-assessment';

describe('sampleQuestion', () => {
  it('asks difficulty, confidence, confidence, difficulty and repeats from the count of prior ordinary trials', () => {
    expect(Array.from({ length: 12 }, (_, prior) => sampleQuestion(prior))).toEqual([
      'difficulty', 'confidence', 'confidence', 'difficulty',
      'difficulty', 'confidence', 'confidence', 'difficulty',
      'difficulty', 'confidence', 'confidence', 'difficulty',
    ]);
    expect(sampleQuestion(4001)).toBe('confidence');
    expect(sampleQuestion(4003)).toBe('difficulty');
  });
});

describe('atSubmission', () => {
  const reports = [...Array.from({ length: 101 }, (_, i) => i), 'skip', 'cannot_say'] as const;

  it('closes a «Non lo so» at once and rejects it with any confidence, a skip included', () => {
    for (const question of ['difficulty', 'confidence', undefined] as const) {
      expect(atSubmission(true, undefined, question)).toEqual({ difficultyReason: 'dont_know', confidence: null, confidenceMissing: 'not_asked' });
      for (const report of reports) expect(atSubmission(true, report, question)).toBeNull();
    }
  });

  it('leaves the difficulty open only when due and refuses a change of question', () => {
    for (const question of ['difficulty', undefined] as const) {
      expect(atSubmission(false, undefined, question)).toEqual({ difficultyReason: null, confidence: null, confidenceMissing: 'not_asked' });
    }
    for (const report of reports) expect(atSubmission(false, report, 'difficulty')).toBeNull();
  });

  it('never asks difficulty in place of an omitted estimate and never invents a skip', () => {
    expect(atSubmission(false, undefined, 'confidence')).toEqual({ difficultyReason: 'not_asked', confidence: null, confidenceMissing: 'not_asked' });
  });

  it('closes an answer with its confidence and keeps a skipped confidence apart from an «I cannot say»', () => {
    for (const question of ['confidence', undefined] as const) {
      for (const report of reports) {
        expect(atSubmission(false, report, question)).toEqual({
          difficultyReason: 'not_asked', confidence: typeof report === 'number' ? report : null,
          confidenceMissing: typeof report === 'number' ? null : report,
        });
      }
    }
  });
});

describe('reportedConfidence', () => {
  it('gives back what each submission reported, so a repeated command compares equal', () => {
    for (const [dontKnow, confidence] of [[false, 0], [false, 73], [false, 'skip'], [false, 'cannot_say'], [false, undefined], [true, undefined]] as const) {
      const closed = atSubmission(dontKnow, confidence, 'confidence');
      if (closed === null) throw new Error('a valid submission was rejected');
      expect(reportedConfidence({ confidence: closed.confidence, confidence_missing: closed.confidenceMissing })).toBe(confidence);
    }
  });

  it('reads a historical row without any self-assessment as an omitted confidence, without guessing a reason', () => {
    expect(reportedConfidence({ confidence: null, confidence_missing: null })).toBeUndefined();
    expect(reportedConfidence({ confidence: 42, confidence_missing: null })).toBe(42);
  });
});

describe('closeDifficulty', () => {
  it('records a perceived difficulty', () => {
    expect(closeDifficulty('easy')).toEqual({ status: 'recorded', value: 'easy', reason: null });
    expect(closeDifficulty('effortful')).toEqual({ status: 'recorded', value: 'effortful', reason: null });
    expect(closeDifficulty('very_hard')).toEqual({ status: 'recorded', value: 'very_hard', reason: null });
  });

  it('keeps a skip apart from an «I cannot say»', () => {
    expect(closeDifficulty('skip')).toEqual({ status: 'skipped', value: null, reason: 'skip' });
    expect(closeDifficulty('cannot_say')).toEqual({ status: 'skipped', value: null, reason: 'cannot_say' });
  });
});

import { describe, expect, it } from 'vitest';
import { compareEasyRecall, EASY_RECALL_INTERVAL_BOUNDS, type EasyRecallAnswer } from './easy-recall';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-17T10:00:00.000Z');
let sequence = 0;
const answer = (exerciseId: string, targetId: string, day: number, values: Partial<EasyRecallAnswer> = {}): EasyRecallAnswer => ({
  exerciseId, targetId, targetRevision: '1', answeredAt: new Date(T0 + day * DAY).toISOString(), sequence: ++sequence,
  responseSeconds: 5, perceivedDifficulty: 'easy', memoryObservation: true, recalled: true, ...values,
});

describe('compareEasyRecall', () => {
  it('pairs each answer with the next recall of its target and compares the two groups at equal intervals', () => {
    const result = compareEasyRecall({ fastAnswerSeconds: 20, answers: [
      answer('f0', 'f', 0), answer('f1', 'f', 10, { perceivedDifficulty: 'effortful' }),
      answer('o0', 'o', 0, { perceivedDifficulty: 'effortful' }), answer('o1', 'o', 10, { recalled: false }),
      answer('s0', 's', 0, { responseSeconds: 600 }), answer('s1', 's', 10),
    ] });
    expect(result.observations.map(({ exerciseId, group, intervalDays, recalled, recallExerciseId }) => ({ exerciseId, group, intervalDays, recalled, recallExerciseId }))).toEqual([
      { exerciseId: 'f0', group: 'fast_easy', intervalDays: 10, recalled: true, recallExerciseId: 'f1' },
      { exerciseId: 'o0', group: 'others', intervalDays: 10, recalled: false, recallExerciseId: 'o1' },
      { exerciseId: 's0', group: 'others', intervalDays: 10, recalled: true, recallExerciseId: 's1' },
    ]);
    expect(result.intervals).toEqual([{ days: [7, 14], fastEasy: { n: 1, recalled: 1 }, others: { n: 2, recalled: 1 }, comparable: true, difference: 0.5 }]);
    expect(result.excluded.map(({ exerciseId, reason }) => [exerciseId, reason])).toEqual([['f1', 'no_next_recall'], ['o1', 'no_next_recall'], ['s1', 'no_next_recall']]);
    expect(result.definition.fastEasy).toContain('20');
  });

  it('declares fast exactly at the limit and not one second after; easy alone or fast alone is not the group', () => {
    const result = compareEasyRecall({ fastAnswerSeconds: 20, answers: [
      answer('a0', 'a', 0, { responseSeconds: 20 }), answer('a1', 'a', 3),
      answer('b0', 'b', 0, { responseSeconds: 21 }), answer('b1', 'b', 3),
      answer('c0', 'c', 0, { perceivedDifficulty: null }), answer('c1', 'c', 3),
    ] });
    expect(Object.fromEntries(result.observations.map(({ exerciseId, group }) => [exerciseId, group]))).toEqual({ a0: 'fast_easy', b0: 'others', c0: 'others' });
  });

  it('never turns a missing counterpart, a revision change or an answer FSRS does not count into an advantage or a disadvantage', () => {
    const result = compareEasyRecall({ fastAnswerSeconds: 20, answers: [
      answer('x0', 'x', 0), answer('x1', 'x', 10, { targetRevision: '2', recalled: false }),
      answer('u0', 'u', 0), answer('u1', 'u', 30, { recalled: false }),
      answer('k0', 'k', 0, { memoryObservation: false }), answer('k1', 'k', 2, { perceivedDifficulty: 'effortful' }), answer('k2', 'k', 4),
      answer('z0', 'z', 0), answer('z1', 'z', 800),
    ] });
    expect(result.excluded).toEqual(expect.arrayContaining([
      { exerciseId: 'x0', targetId: 'x', reason: 'revision_changed' },
      { exerciseId: 'k0', targetId: 'k', reason: 'not_memory_observation' },
      { exerciseId: 'z0', targetId: 'z', reason: 'no_comparable_interval' },
    ]));
    expect(result.observations.map(({ exerciseId }) => exerciseId).sort()).toEqual(['k1', 'u0']);
    // k1 is the next recall after an uncounted answer: paired with k2, two days later, not with k0.
    expect(result.observations.find(({ exerciseId }) => exerciseId === 'k1')).toMatchObject({ intervalDays: 2, recallExerciseId: 'k2', group: 'others' });
    expect(result.intervals).toEqual([
      { days: [2, 4], fastEasy: { n: 0, recalled: 0 }, others: { n: 1, recalled: 1 }, comparable: false, difference: null },
      { days: [30, 60], fastEasy: { n: 1, recalled: 0 }, others: { n: 0, recalled: 0 }, comparable: false, difference: null },
    ]);
  });

  it('orders answers of the same instant by evaluation sequence, and refuses a limit that is not positive', () => {
    const result = compareEasyRecall({ fastAnswerSeconds: 20, answers: [answer('later', 't', 1, { sequence: 9 }), answer('first', 't', 1, { sequence: 1 })] });
    expect(result.observations).toEqual([expect.objectContaining({ exerciseId: 'first', recallExerciseId: 'later', intervalDays: 0 })]);
    expect(() => compareEasyRecall({ fastAnswerSeconds: 0, answers: [] })).toThrow();
    expect(EASY_RECALL_INTERVAL_BOUNDS[0]).toBe(0);
  });
});

import { describe, expect, it } from 'vitest';
import { compareEasyRecall, EASY_RECALL_INTERVAL_BOUNDS, EASY_RECALL_MIN_SAMPLE, type EasyRecallAnswer } from './easy-recall';

const DAY = 86_400_000;
const T0 = Date.parse('2026-11-17T10:00:00.000Z');
let sequence = 0;
const answer = (exerciseId: string, targetId: string, day: number, values: Partial<EasyRecallAnswer> = {}): EasyRecallAnswer => ({
  exerciseId, targetId, targetRevision: '1', answeredAt: new Date(T0 + day * DAY).toISOString(), sequence: ++sequence,
  responseSeconds: 5, perceivedDifficulty: 'easy', level: 1, exerciseType: 'completion', estimatedDurationSeconds: null, policyVersion: 'fsrs-v1',
  uncounted: null, recalled: true, ...values,
});
const settings = { fastAnswerSeconds: 20, fastDurationFactor: 0.5 };

describe('compareEasyRecall', () => {
  it('pairs each answer with the next recall of its target and compares the two groups at equal intervals', () => {
    const result = compareEasyRecall({ ...settings, answers: [
      answer('f0', 'f', 0), answer('f1', 'f', 10, { perceivedDifficulty: 'effortful' }),
      answer('o0', 'o', 0, { perceivedDifficulty: 'effortful' }), answer('o1', 'o', 10, { recalled: false }),
      answer('s0', 's', 0, { responseSeconds: 600 }), answer('s1', 's', 10),
    ] });
    expect(result.observations.map(({ exerciseId, group, intervalDays, recalled, recallExerciseId }) => ({ exerciseId, group, intervalDays, recalled, recallExerciseId }))).toEqual([
      { exerciseId: 'f0', group: 'fast_easy', intervalDays: 10, recalled: true, recallExerciseId: 'f1' },
      { exerciseId: 'o0', group: 'others', intervalDays: 10, recalled: false, recallExerciseId: 'o1' },
      { exerciseId: 's0', group: 'others', intervalDays: 10, recalled: true, recallExerciseId: 's1' },
    ]);
    expect(result.intervals).toEqual([{ level: 1, policyVersion: 'fsrs-v1', days: [7, 14], fastEasy: { n: 1, recalled: 1 }, others: { n: 2, recalled: 1 }, comparable: true, difference: 0.5, smallSample: true }]);
    expect(result.excluded.map(({ exerciseId, reason }) => [exerciseId, reason])).toEqual([['f1', 'no_next_recall'], ['o1', 'no_next_recall'], ['s1', 'no_next_recall']]);
    expect(result.definition.fastEasy).toContain('20');
    expect(result.minSample).toBe(EASY_RECALL_MIN_SAMPLE);
  });

  it('measures «fast» against the estimated duration of the exercise, and falls back to the declared seconds only without an estimate', () => {
    const result = compareEasyRecall({ ...settings, answers: [
      // 60 s estimated: fast up to 30 s.
      answer('a0', 'a', 0, { responseSeconds: 30, estimatedDurationSeconds: 60 }), answer('a1', 'a', 3),
      answer('b0', 'b', 0, { responseSeconds: 31, estimatedDurationSeconds: 60 }), answer('b1', 'b', 3),
      // 10 s estimated: 8 s is not fast, even under the fallback seconds.
      answer('c0', 'c', 0, { responseSeconds: 8, estimatedDurationSeconds: 10 }), answer('c1', 'c', 3),
      // No estimate: the fallback seconds, declared on the observation.
      answer('d0', 'd', 0, { responseSeconds: 20 }), answer('d1', 'd', 3),
      answer('e0', 'e', 0, { responseSeconds: 21 }), answer('e1', 'e', 3),
      // Fast without «easy» is not the group.
      answer('g0', 'g', 0, { responseSeconds: 1, estimatedDurationSeconds: 60, perceivedDifficulty: null }), answer('g1', 'g', 3),
    ] });
    const byId = Object.fromEntries(result.observations.map((entry) => [entry.exerciseId, entry]));
    expect(Object.fromEntries(Object.entries(byId).map(([id, entry]) => [id, entry.group]))).toEqual({ a0: 'fast_easy', b0: 'others', c0: 'others', d0: 'fast_easy', e0: 'others', g0: 'others' });
    expect(byId.a0).toMatchObject({ fastBasis: 'estimated_duration', fastLimitSeconds: 30 });
    expect(byId.d0).toMatchObject({ fastBasis: 'fallback_seconds', fastLimitSeconds: 20 });
    expect(result.definition.fastEasy).toMatch(/durata stimata/);
  });

  it('keeps level, exercise type and policy on every observation and never mixes levels or policies in one interval', () => {
    const result = compareEasyRecall({ ...settings, answers: [
      answer('l1', 'x', 0, { level: 1 }), answer('l1r', 'x', 10),
      answer('l3', 'y', 0, { level: 3, exerciseType: 'open_short', perceivedDifficulty: 'effortful' }), answer('l3r', 'y', 10, { level: 3 }),
      answer('p2', 'z', 0, { level: 1, policyVersion: 'fsrs-v2', perceivedDifficulty: 'effortful' }), answer('p2r', 'z', 10, { level: 1, policyVersion: 'fsrs-v2' }),
    ] });
    expect(result.observations.find(({ exerciseId }) => exerciseId === 'l3')).toMatchObject({ level: 3, exerciseType: 'open_short', policyVersion: 'fsrs-v1' });
    expect(result.intervals.map(({ level, policyVersion, fastEasy, others, comparable }) => ({ level, policyVersion, fast: fastEasy.n, others: others.n, comparable }))).toEqual([
      { level: 1, policyVersion: 'fsrs-v1', fast: 1, others: 0, comparable: false },
      { level: 1, policyVersion: 'fsrs-v2', fast: 0, others: 1, comparable: false },
      { level: 3, policyVersion: 'fsrs-v1', fast: 0, others: 1, comparable: false },
    ]);
  });

  it('declares every answer FSRS does not count with its reason, and never pairs across one', () => {
    const result = compareEasyRecall({ ...settings, answers: [
      // A clarification between k0 and k2: the pair k0 → k2 would count a recall the Tutor helped.
      answer('k0', 'k', 0), answer('k1', 'k', 2, { uncounted: 'after_clarification' }), answer('k2', 'k', 4), answer('k3', 'k', 6, { perceivedDifficulty: 'effortful' }),
      answer('v0', 'v', 0, { uncounted: 'invalid_evidence' }), answer('m0', 'm', 0, { uncounted: 'not_measured' }),
    ] });
    expect(result.excluded).toEqual(expect.arrayContaining([
      { exerciseId: 'k0', targetId: 'k', reason: 'uncounted_answer_between' },
      { exerciseId: 'k1', targetId: 'k', reason: 'after_clarification' },
      { exerciseId: 'v0', targetId: 'v', reason: 'invalid_evidence' },
      { exerciseId: 'm0', targetId: 'm', reason: 'not_measured' },
      { exerciseId: 'k3', targetId: 'k', reason: 'no_next_recall' },
    ]));
    expect(result.observations.map(({ exerciseId, recallExerciseId }) => [exerciseId, recallExerciseId])).toEqual([['k2', 'k3']]);
  });

  it('never turns a missing counterpart or a revision change into an advantage or a disadvantage, and flags small samples', () => {
    const result = compareEasyRecall({ ...settings, answers: [
      answer('x0', 'x', 0), answer('x1', 'x', 10, { targetRevision: '2', recalled: false }),
      answer('u0', 'u', 0), answer('u1', 'u', 30, { recalled: false }),
      answer('z0', 'z', 0), answer('z1', 'z', 800),
    ] });
    expect(result.excluded).toEqual(expect.arrayContaining([
      { exerciseId: 'x0', targetId: 'x', reason: 'revision_changed' },
      { exerciseId: 'z0', targetId: 'z', reason: 'no_comparable_interval' },
    ]));
    expect(result.intervals).toEqual([
      { level: 1, policyVersion: 'fsrs-v1', days: [30, 60], fastEasy: { n: 1, recalled: 0 }, others: { n: 0, recalled: 0 }, comparable: false, difference: null, smallSample: true },
    ]);
    const many = Array.from({ length: EASY_RECALL_MIN_SAMPLE }, (_, index) => [
      answer(`fa${index}`, `fa${index}`, 0), answer(`fb${index}`, `fa${index}`, 10),
      answer(`oa${index}`, `oa${index}`, 0, { perceivedDifficulty: 'effortful' }), answer(`ob${index}`, `oa${index}`, 10),
    ]).flat();
    expect(compareEasyRecall({ ...settings, answers: many }).intervals).toEqual([expect.objectContaining({ comparable: true, smallSample: false, difference: 0 })]);
  });

  it('orders answers of the same instant by evaluation sequence, and refuses settings that are not positive', () => {
    const result = compareEasyRecall({ ...settings, answers: [answer('later', 't', 1, { sequence: 9 }), answer('first', 't', 1, { sequence: 1 })] });
    expect(result.observations).toEqual([expect.objectContaining({ exerciseId: 'first', recallExerciseId: 'later', intervalDays: 0 })]);
    expect(() => compareEasyRecall({ ...settings, fastAnswerSeconds: 0, answers: [] })).toThrow();
    expect(() => compareEasyRecall({ ...settings, fastDurationFactor: 0, answers: [] })).toThrow();
    expect(EASY_RECALL_INTERVAL_BOUNDS[0]).toBe(0);
  });
});

import { describe, expect, it } from 'vitest';
import { measureNeedCoverage, measurePlanAdherence, measureReturn } from './review-adherence';

const day = (days: number, hours = 0) => new Date(Date.parse('2026-03-01T09:00:00Z') + days * 86_400_000 + hours * 3_600_000);

describe('measureReturn', () => {
  it('sees a return between the second and the seventh day after the first session', () => {
    expect(measureReturn([day(0), day(1)], day(10)).returnedInFirstWeek).toBe('yes');
    expect(measureReturn([day(0), day(6, 23)], day(10)).returnedInFirstWeek).toBe('yes');
  });

  it('does not count a second session on the first day or after the seventh', () => {
    expect(measureReturn([day(0), day(0, 23)], day(10)).returnedInFirstWeek).toBe('no');
    expect(measureReturn([day(0), day(7)], day(10)).returnedInFirstWeek).toBe('no');
  });

  it('keeps a first week still open apart from a missed return', () => {
    expect(measureReturn([day(0)], day(3)).returnedInFirstWeek).toBe('not_yet_observable');
    expect(measureReturn([day(0)], day(7)).returnedInFirstWeek).toBe('no');
    expect(measureReturn([], day(3))).toEqual({ returnedInFirstWeek: 'no_sessions', sessionsPerWeek: [] });
  });

  it('counts sessions per week including empty weeks', () => {
    expect(measureReturn([day(15), day(0), day(2), day(6)], day(22)).sessionsPerWeek).toEqual([3, 0, 1, 0]);
  });
});

describe('measurePlanAdherence', () => {
  it('keeps proposed and uncompleted reviews of past days in the denominator', () => {
    const reading = measurePlanAdherence([
      { date: '2026-03-01', proposedTargetIds: ['a', 'b', 'c'], completedTargetIds: ['a'] },
      { date: '2026-03-02', proposedTargetIds: ['b', 'c'], completedTargetIds: ['b', 'c'] },
      { date: '2026-03-03', proposedTargetIds: [], completedTargetIds: [] },
    ]);
    expect(reading.adherence).toEqual({ status: 'measured', done: 3, total: 5, rate: 0.6 });
    expect(reading.days[0]).toEqual({ date: '2026-03-01', proposed: 3, completed: 1, notCompleted: 2 });
  });

  it('does not credit the plan with reviews it did not propose', () => {
    const reading = measurePlanAdherence([{ date: '2026-03-01', proposedTargetIds: ['a'], completedTargetIds: ['a', 'a', 'z'] }]);
    expect(reading.adherence).toMatchObject({ done: 1, total: 1 });
  });

  it('is not evaluable without proposed reviews', () => {
    expect(measurePlanAdherence([]).adherence).toEqual({ status: 'not_evaluable', done: 0, total: 0 });
  });
});

describe('measureNeedCoverage', () => {
  const period = { from: day(0), to: day(7) };

  it('counts unserved deadlines in the real need, by reason', () => {
    const reading = measureNeedCoverage(
      [
        { targetId: 'a', reason: 'due', neededAt: day(1), verifiedAt: day(2) },
        { targetId: 'b', reason: 'due', neededAt: day(1) },
        { targetId: 'c', reason: 'reconfirm', neededAt: day(3), verifiedAt: day(4) },
        { targetId: 'd', reason: 'due', neededAt: day(9), verifiedAt: day(9) },
      ],
      period,
    );
    expect(reading.coverage).toEqual({ status: 'measured', done: 2, total: 3, rate: 2 / 3 });
    expect(reading.byReason.due).toMatchObject({ done: 1, total: 2 });
    expect(reading.byReason.reconfirm).toMatchObject({ done: 1, total: 1 });
  });

  it('does not count a check made before the need or after the period', () => {
    const reading = measureNeedCoverage(
      [
        { targetId: 'a', reason: 'due', neededAt: day(2), verifiedAt: day(1) },
        { targetId: 'b', reason: 'due', neededAt: day(2), verifiedAt: day(8) },
      ],
      period,
    );
    expect(reading.coverage).toMatchObject({ done: 0, total: 2, rate: 0 });
  });

  it('is not evaluable when nothing needed a check', () => {
    expect(measureNeedCoverage([], period).coverage.status).toBe('not_evaluable');
    expect(measureNeedCoverage([], period).byReason.reconfirm.status).toBe('not_evaluable');
  });
});

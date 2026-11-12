import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import type { MemoryObservation } from './memory';
import { measureRetention } from './retention';

const start = Date.parse('2026-01-01T10:00:00Z');
const DAY = 86_400_000;
let sequence = 0;

function seen(targetId: string, days: number, rating: MemoryObservation['rating'], extra: Partial<MemoryObservation> = {}): MemoryObservation {
  sequence += 1;
  const at = new Date(start + days * DAY).toISOString();
  return { id: `e${sequence}`, targetId, targetRevision: 'r1', answeredAt: at, recordedAt: at, sequence, afterClarification: false, validity: 'active', rating, ...extra };
}
const now = new Date(start + 400 * DAY);

describe('measureRetention', () => {
  it.each([
    [4.99, undefined],
    [5, 'days7'],
    [9, 'days7'],
    [9.01, undefined],
    [24.99, undefined],
    [25, 'days30'],
    [35, 'days30'],
    [35.01, undefined],
  ] as const)('places a recall after %s days in %s', (delay, expected) => {
    const report = measureRetention([seen('t', 0, Rating.Good), seen('t', delay, Rating.Good)], now);
    expect(report.windows.days7.total).toBe(expected === 'days7' ? 1 : 0);
    expect(report.windows.days30.total).toBe(expected === 'days30' ? 1 : 0);
    expect(report.excluded.outsideWindows).toHaveLength(expected ? 0 : 1);
  });

  it('counts Good as success and Again as failure with real delays and denominators', () => {
    const report = measureRetention(
      [seen('a', 0, Rating.Good), seen('a', 7, Rating.Good), seen('b', 0, Rating.Good), seen('b', 6.5, Rating.Again), seen('c', 1, Rating.Again), seen('c', 9, Rating.Good)],
      now,
    );
    expect(report.windows.days7).toMatchObject({ status: 'measured', successes: 2, failures: 1, total: 3, rate: 2 / 3 });
    expect(report.windows.days7.recalls.map((recall) => recall.delayDays)).toEqual([6.5, 7, 8]);
    expect(report.windows.days30).toMatchObject({ status: 'not_evaluable', total: 0 });
  });

  it('measures each recall from the previous valid observation, not from the first', () => {
    const report = measureRetention([seen('t', 0, Rating.Good), seen('t', 7, Rating.Good), seen('t', 37, Rating.Again)], now);
    expect(report.windows.days7.total).toBe(1);
    expect(report.windows.days30).toMatchObject({ status: 'measured', successes: 0, failures: 1, rate: 0 });
  });

  it('reports a window without observations as not evaluable, never zero, whatever the calendar says', () => {
    const report = measureRetention([seen('t', 0, Rating.Good)], now);
    expect(report.windows.days7).toEqual({ status: 'not_evaluable', total: 0, recalls: [], notYetObservable: 0 });
    expect(report.windows.days30.status).toBe('not_evaluable');
    expect(measureRetention([], now).windows.days7.status).toBe('not_evaluable');
  });

  it('tells targets still too recent for a window apart from missing data', () => {
    const report = measureRetention([seen('t', 0, Rating.Good), seen('u', 0, Rating.Good)], new Date(start + 6 * DAY));
    expect(report.windows.days7.notYetObservable).toBe(0);
    expect(report.windows.days30.notYetObservable).toBe(2);
  });

  it('keeps other revisions, ineligible answers and non-active evidence out of both rates', () => {
    const report = measureRetention(
      [
        seen('t', 0, Rating.Good),
        seen('t', 3, null), // does not measure memory: neither a recall nor a new anchor
        seen('t', 4, Rating.Again, { afterClarification: true }),
        seen('t', 5, Rating.Again, { validity: 'invalidated' }),
        seen('t', 6, Rating.Again, { validity: 'contested' }),
        seen('t', 7, Rating.Good),
        seen('t', 14, Rating.Good, { targetRevision: 'r2' }),
        seen('t', 21, Rating.Again, { targetRevision: 'r2' }),
      ],
      now,
    );
    expect(report.windows.days7).toMatchObject({ successes: 1, failures: 1, total: 2 });
    expect(report.windows.days7.recalls.map((recall) => recall.delayDays)).toEqual([7, 7]);
    expect(report.excluded).toMatchObject({ differentRevision: 1, ineligible: 2, notActive: 2, outsideWindows: [] });
  });

  it('orders by the real answer time, not by input order', () => {
    const first = seen('t', 0, Rating.Good);
    const second = seen('t', 30, Rating.Good);
    expect(measureRetention([second, first], now).windows.days30.total).toBe(1);
  });
});

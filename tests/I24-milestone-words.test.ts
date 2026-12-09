// I24: a first milestone without a measurable attempt (its only pass contested, or the facts of the attempt gone) is named, so the
// historical milestone stays readable after a contest or a patch.
import { describe, expect, it } from 'vitest';
import { milestoneLines, uncountedMilestones } from '../apps/web/app/velocity-words';

const completed = (overrides: object) => ({
  firstMilestones: 0, sampleSize: 0, medianAttempts: null, medianCalendarDays: null, demonstrated: 0,
  unmeasured: { count: 0, description: 'Prime milestone senza alcun tentativo reale osservato.' }, cases: [], ...overrides,
}) as Parameters<typeof milestoneLines>[0];

describe('I24: first milestones without a case are named', () => {
  it('names the target of each uncounted milestone of the period, by origin, and only of the period', () => {
    const history = [
      { targetId: 'old', learnedAt: '2026-01-01T00:00:00.000Z', origin: 'path' as const },
      { targetId: 't1', learnedAt: '2026-02-02T00:00:00.000Z', origin: 'path' as const },
      { targetId: 't1', learnedAt: '2026-02-09T00:00:00.000Z', origin: 'path' as const },
      { targetId: 'd1', learnedAt: '2026-02-03T00:00:00.000Z', origin: 'demonstrated' as const },
    ];
    const reading = completed({ firstMilestones: 2, demonstrated: 1, unmeasured: { count: 2, description: 'x' } });
    const uncounted = uncountedMilestones(history, '2026-02-01T00:00:00.000Z', reading);
    expect(uncounted).toEqual({ demonstrated: ['d1'], path: ['t1'] });
    expect(milestoneLines(reading, uncounted)).toEqual([
      '1 già dimostrato (obiettivi d1) in un pretest o in un test-out, senza tentativi misurabili, fuori dalla mediana.',
      '1 prima milestone senza tentativi misurabili (obiettivi t1): la milestone resta, ma i suoi tentativi non si possono contare (x).',
    ]);
  });
});

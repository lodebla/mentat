// FIXI08 P5: the panel does not say there is no first milestone when there is one it cannot measure.
import { describe, expect, it } from 'vitest';
import { milestoneLines } from '../apps/web/app/velocity-words';

const completed = (overrides: object) => ({
  firstMilestones: 0, sampleSize: 0, medianAttempts: null, medianCalendarDays: null, demonstrated: 0,
  unmeasured: { count: 0, description: 'Prime milestone senza alcun tentativo reale osservato.' }, cases: [], ...overrides,
}) as Parameters<typeof milestoneLines>[0];

describe('FIXI08: first milestones in words', () => {
  it('says there is none only when there is none', () => {
    expect(milestoneLines(completed({}))).toEqual(['Nessun target appreso per la prima volta nel periodo.']);
  });

  it('does not contradict the weekly count when the only pass was contested: the milestone stays, its attempts cannot be counted', () => {
    const lines = milestoneLines(completed({ firstMilestones: 1, unmeasured: { count: 1, description: 'x' } }));
    expect(lines.join('\n')).not.toMatch(/Nessun target appreso/);
    expect(lines.join('\n')).toMatch(/1 prima milestone senza tentativi misurabili/);
  });

  it('counts the demonstrations apart, also with no measurable attempt', () => {
    const lines = milestoneLines(completed({ firstMilestones: 1, demonstrated: 1 }));
    expect(lines.join('\n')).not.toMatch(/Nessun target appreso/);
    expect(lines.join('\n')).toMatch(/1 già dimostrat/);
  });
});

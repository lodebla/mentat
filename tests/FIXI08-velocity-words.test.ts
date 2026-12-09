// FIXI08 P5: the panel does not say there is no first milestone when there is one it cannot measure.
import { describe, expect, it } from 'vitest';
import { milestoneLines } from '../apps/web/app/velocity-words';

const completed = (overrides: object) => ({
  firstMilestones: 0, sampleSize: 0, medianAttempts: null, medianCalendarDays: null, demonstrated: 0,
  unmeasured: { count: 0, description: 'Prime milestone senza alcun tentativo reale osservato.' }, cases: [], ...overrides,
}) as Parameters<typeof milestoneLines>[0];

describe('FIXI08: first milestones in words', () => {
  it('says there is none only when there is none', () => {
    expect(milestoneLines(completed({}))).toEqual(['Nessun obiettivo appreso per la prima volta nel periodo.']);
  });

  it('does not contradict the weekly count when the only pass was contested: the milestone stays, its attempts cannot be counted', () => {
    const lines = milestoneLines(completed({ firstMilestones: 1, unmeasured: { count: 1, description: 'x' } }));
    expect(lines.join('\n')).not.toMatch(/Nessun obiettivo appreso/);
    expect(lines.join('\n')).toMatch(/1 prima milestone senza tentativi misurabili/);
  });

  it('counts the demonstrations apart, also with no measurable attempt', () => {
    const lines = milestoneLines(completed({ firstMilestones: 1, demonstrated: 1 }));
    expect(lines.join('\n')).not.toMatch(/Nessun obiettivo appreso/);
    expect(lines.join('\n')).toMatch(/1 già dimostrat/);
  });

  it('keeps a demonstration with no measurable attempt in the unmeasured total, with one line of detail for it and none for the others', () => {
    const lines = milestoneLines(completed({ firstMilestones: 1, demonstrated: 1, unmeasured: { count: 1, description: 'x' } }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/1 già dimostrat/);
    expect(lines.join('\n')).not.toMatch(/prima milestone senza tentativi/);
    // With a milestone of the path too: the demonstration is not counted twice.
    const both = milestoneLines(completed({ firstMilestones: 2, demonstrated: 1, unmeasured: { count: 2, description: 'x' } }));
    expect(both).toHaveLength(2);
    expect(both.join('\n')).toMatch(/1 prima milestone senza tentativi misurabili/);
  });
});

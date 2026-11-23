import { describe, expect, it } from 'vitest';
import { decideExplainAgain, type TrialOutcome } from './explain-again';

const at = (hour: number) => new Date(Date.UTC(2026, 10, 17, hour));
const trial = (verdict: TrialOutcome['verdict'], hour: number): TrialOutcome => ({ verdict, evaluatedAt: at(hour) });
const base = { source: 'code_selected', trialOpen: false } as const;

describe('decideExplainAgain', () => {
  it('offers after two consecutive non-pass outcomes, whatever their order in the input', () => {
    expect(decideExplainAgain({ ...base, outcomes: [trial('partial', 3), trial('pass', 1), trial('fail', 2)] }))
      .toMatchObject({ offer: true, consecutiveNonPass: 2 });
  });

  it('does not offer after one non-pass, or when a pass breaks the run', () => {
    expect(decideExplainAgain({ ...base, outcomes: [trial('pass', 1), trial('fail', 2)] }).offer).toBe(false);
    expect(decideExplainAgain({ ...base, outcomes: [trial('fail', 1), trial('fail', 2), trial('pass', 3)] }))
      .toMatchObject({ offer: false, consecutiveNonPass: 0 });
  });

  it('offers again after a third non-pass and counts the whole run', () => {
    expect(decideExplainAgain({ ...base, outcomes: [trial('fail', 1), trial('fail', 2), trial('fail', 3)] }))
      .toMatchObject({ offer: true, consecutiveNonPass: 3 });
  });

  it('never offers while a trial is open', () => {
    expect(decideExplainAgain({ ...base, trialOpen: true, outcomes: [trial('fail', 1), trial('fail', 2)] }).offer).toBe(false);
  });

  it('keeps the given order of outcomes evaluated at the same instant', () => {
    expect(decideExplainAgain({ ...base, outcomes: [trial('fail', 1), trial('fail', 2), trial('pass', 2)] }).offer).toBe(false);
    expect(decideExplainAgain({ ...base, outcomes: [trial('pass', 2), trial('fail', 2), trial('fail', 2)] }).offer).toBe(true);
  });

  it('blocks only the Tutor study exercise action, never the trials the code chooses', () => {
    const outcomes = [trial('fail', 1), trial('partial', 2)];
    expect(decideExplainAgain({ ...base, source: 'tutor_study', outcomes }).blocksTutorExercise).toBe(true);
    expect(decideExplainAgain({ ...base, source: 'code_selected', outcomes }).blocksTutorExercise).toBe(false);
    expect(decideExplainAgain({ ...base, source: 'review', outcomes }).blocksTutorExercise).toBe(false);
    expect(decideExplainAgain({ ...base, source: 'tutor_study', outcomes: [trial('fail', 1)] }).blocksTutorExercise).toBe(false);
  });
});

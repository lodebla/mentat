import { describe, expect, it } from 'vitest';
import { EXERCISE_CONTESTED_MESSAGE, type ExerciseView } from '@mentat/contract';
import { exerciseReturnFact } from './tutor-context';
import { checkForReturn } from './exercise-check';

const at = '2026-01-02T03:04:05.000Z';
const proposal = { kind: 'execution', criterionId: 'root', basis: '√64', step: '7' } as const;
const common = { exerciseId: 'a', projectId: 'p', targetId: 't', targetRevision: '1', version: 1 };
const submission = {
  ...common, answer: { kind: 'answer', response: { type: 'open_short', text: '√64=7' } },
  answeredAt: at, workId: 'w', evaluationRunId: 'r',
} as const;
const difficulty = { status: 'skipped', reason: 'cannot_say', reportedAt: at } as const;
const evidence = { evidenceId: 'e', outcome: 'fail' as const, criteria: [{ id: 'root', met: false }] };
const evaluated = { ...submission, phase: 'evaluated' as const, difficulty, evidence };
const outcomeTurn = { trigger: 'outcome', hasQuestion: false } as const;

describe('D01: focus of the Tutor comment after an exercise', () => {
  it('offers no check before a grade or on a technical return, even after a successful retry', () => {
    const pending: ExerciseView[] = [
      { ...common, phase: 'awaiting_answer', shownAt: at },
      { ...submission, phase: 'difficulty_pending', difficulty: { status: 'pending' } },
      { ...submission, phase: 'evaluating', difficulty },
    ];
    for (const view of [null, ...pending]) expect(checkForReturn(view, outcomeTurn, proposal)).toBeUndefined();
    expect(checkForReturn(evaluated, { ...outcomeTurn, trigger: 'failure' }, proposal)).toBeUndefined();
    expect(checkForReturn(evaluated, outcomeTurn, proposal)).toBe('execution');
  });

  it('leaves the next reply to the open question even when a check would be grounded', () => {
    const turn = { ...outcomeTurn, hasQuestion: true };
    expect(checkForReturn(evaluated, turn, proposal)).toBeUndefined();
    expect(checkForReturn(evaluated, turn, { kind: 'unknown' })).toBeUndefined();
  });
  it('does not infer the focus from perceived difficulty or score', () => {
    for (const value of ['easy', 'effortful', 'very_hard'] as const) {
      const view = { ...evaluated, difficulty: { status: 'recorded' as const, value, reportedAt: at } };
      expect(checkForReturn(view, outcomeTurn, proposal)).toBe('execution');
      expect(checkForReturn(view, outcomeTurn, { kind: 'unknown' })).toBe('unknown');
    }
    expect(checkForReturn({ ...evaluated, evidence: { ...evidence, outcome: 'partial' } }, outcomeTurn, proposal)).toBe('execution');
    expect(checkForReturn({ ...evaluated, evidence: { ...evidence, outcome: 'pass' } }, outcomeTurn, proposal)).toBeUndefined();
  });

  it('checks a reported value only on an unanswered requirement of this exercise', () => {
    const response = { type: 'open_short', text: '12, quindi 21' };
    const view = { ...evaluated, answer: { kind: 'answer' as const, response } };
    const compare = { kind: 'comparison', criterionId: 'root', basis: '12', step: '21' } as const;
    expect(checkForReturn(view, outcomeTurn, compare)).toBe('digits');
    expect(checkForReturn(view, outcomeTurn, { ...compare, criterionId: 'other' })).toBe('unknown');
    expect(checkForReturn(view, { ...outcomeTurn, hasQuestion: true }, compare)).toBeUndefined();
  });

  it('uses the exact space instead of treating a misspelling as a calculation', () => {
    const response = { type: 'completion', answers: [{ spaceId: 's1', value: 'deviazioene' }] };
    const view = { ...evaluated, answer: { kind: 'answer' as const, response } };
    expect(checkForReturn(view, outcomeTurn, { kind: 'unknown' })).toBe('completion');
    expect(checkForReturn(view, outcomeTurn, proposal)).toBe('completion');
    expect(checkForReturn({ ...view, evidence: { ...evidence, outcome: 'pass' } }, outcomeTurn, proposal)).toBeUndefined();
    expect(checkForReturn(view, { ...outcomeTurn, hasQuestion: true }, proposal)).toBeUndefined();
    expect(checkForReturn(view, { ...outcomeTurn, trigger: 'failure' }, proposal)).toBeUndefined();
  });
  it('does not treat a choice, an omission and a flagged answer as the same evidence', () => {
    const choice = { kind: 'answer' as const, response: { type: 'multiple_choice', selectedOptionIds: ['o1'] } };
    expect(checkForReturn({ ...evaluated, answer: choice }, outcomeTurn, proposal)).toBe('unknown');
    expect(checkForReturn({ ...evaluated, answer: { kind: 'dont_know' } }, outcomeTurn, proposal)).toBeUndefined();
    for (const flag of ['off_topic', 'empty', 'instruction_attempt']) {
      const flagged = { ...evidence, detail: { flags: [flag] } };
      expect(checkForReturn({ ...evaluated, evidence: flagged }, outcomeTurn, proposal)).toBeUndefined();
    }
  });

  it('withholds both the suggested check and the original grading material when contested', () => {
    const contestation = { eventId: 'c', contestedAt: at, reason: null, message: EXERCISE_CONTESTED_MESSAGE } as const;
    const view = { ...evaluated, contestation };
    expect(checkForReturn(view, outcomeTurn, proposal)).toBeUndefined();
    expect(exerciseReturnFact(view, 'outcome')).toEqual({ tipo: 'esito_contestato', targetId: 't' });
  });
});

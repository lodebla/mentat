import { describe, expect, it } from 'vitest';
import { EXERCISE_CONTESTED_MESSAGE, type ExerciseView } from '@mentat/contract';
import { exerciseReturnFact } from './tutor-context';
import { checkForReturn } from './exercise-check';
import { exerciseFocus } from './exercise-focus';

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
    expect(checkForReturn({ ...evaluated, answer: { kind: 'dont_know' } }, outcomeTurn, proposal)).toBe('start');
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

const contestation = { eventId: 'c', contestedAt: at, reason: null, message: EXERCISE_CONTESTED_MESSAGE } as const;
const dontKnow = { ...evaluated, answer: { kind: 'dont_know' as const }, solution: { text: '√64=8' } };
const rubric = [{ id: 'given', met: true }, { id: 'chosen', met: false }, { id: 'later', met: false }, { id: 'last', met: true }];
const partialOpen = { ...evaluated, evidence: { ...evidence, outcome: 'partial' as const, criteria: rubric } };
const onChosen = { ...proposal, criterionId: 'chosen' };
const closed = (response: Record<string, unknown>, detail?: Record<string, unknown>) => ({
  ...partialOpen,
  answer: { kind: 'answer' as const, response },
  evidence: { ...partialOpen.evidence, ...(detail && { detail }) },
});
const choice = (detail?: Record<string, unknown>) => closed({ type: 'multiple_choice', selectedOptionIds: ['o1', 'o3'] }, detail);

describe('D04: one point to work on after the grade', () => {
  it('offers a first step after «Non lo so» on a fail, whatever the proposal', () => {
    for (const offered of [undefined, { kind: 'unknown' } as const, proposal]) {
      expect(checkForReturn(dontKnow, outcomeTurn, offered)).toBe('start');
    }
    expect(exerciseFocus(dontKnow)).toEqual({ kind: 'start' });
  });

  it('applies every exclusion before any invitation', () => {
    const views = [
      dontKnow, partialOpen, choice({ incorrectSelectedOptionIds: ['o3'] }), closed({ type: 'completion', answers: [] }),
    ];
    for (const view of views) {
      expect(checkForReturn(view, { ...outcomeTurn, hasQuestion: true }, onChosen)).toBeUndefined();
      expect(checkForReturn(view, { ...outcomeTurn, trigger: 'failure' }, onChosen)).toBeUndefined();
      const flagged = { ...view, evidence: { ...view.evidence, detail: { flags: ['off_topic'], incorrectSelectedOptionIds: ['o3'] } } };
      const passed = { ...view, evidence: { ...view.evidence, outcome: 'pass' as const } };
      for (const excluded of [flagged, passed, { ...view, contestation }]) {
        expect(checkForReturn(excluded, outcomeTurn, onChosen)).toBeUndefined();
        expect(exerciseFocus(excluded)).toBeUndefined();
      }
    }
    expect(exerciseFocus({ ...submission, phase: 'evaluating', difficulty })).toBeUndefined();
    expect(exerciseFocus(null)).toBeUndefined();
    expect(checkForReturn({ ...partialOpen, evidence: { ...partialOpen.evidence, detail: { flags: [] } } }, outcomeTurn)).toBe('gap');
  });

  it('gives no automatic invitation on an attempted fail without a proposal', () => {
    expect(checkForReturn(evaluated, outcomeTurn)).toBeUndefined();
    expect(checkForReturn(evaluated, outcomeTurn, { kind: 'unknown' })).toBe('unknown');
    const failedCompletion = { ...evaluated, answer: { kind: 'answer' as const, response: { type: 'completion', answers: [] } } };
    expect(checkForReturn(failedCompletion, outcomeTurn)).toBeUndefined();
    expect(checkForReturn(failedCompletion, outcomeTurn, proposal)).toBe('completion');
    expect(exerciseFocus(evaluated)).toBeUndefined();
  });

  it('picks the first unmet criterion in rubric order on a partial open answer', () => {
    expect(exerciseFocus(partialOpen)).toEqual({ kind: 'criterion', criterionId: 'chosen' });
    expect(checkForReturn(partialOpen, outcomeTurn, onChosen)).toBe('execution');
    expect(checkForReturn(partialOpen, outcomeTurn)).toBe('gap');
    expect(checkForReturn(partialOpen, outcomeTurn, { kind: 'unknown' })).toBe('gap');
    expect(checkForReturn(partialOpen, outcomeTurn, { ...onChosen, step: '9' })).toBe('gap');
  });

  it('refuses a grounded proposal on another unmet criterion', () => {
    expect(checkForReturn(partialOpen, outcomeTurn, { ...proposal, criterionId: 'later' })).toBe('gap');
    expect(checkForReturn(partialOpen, outcomeTurn, { ...proposal, criterionId: 'given' })).toBe('gap');
  });

  it('points a partial closed answer at its own element', () => {
    expect(checkForReturn(closed({ type: 'completion', answers: [] }), outcomeTurn)).toBe('space');
    expect(checkForReturn(closed({ type: 'matching', pairs: [] }), outcomeTurn, proposal)).toBe('pair');
    expect(exerciseFocus(closed({ type: 'matching', pairs: [] }))).toEqual({ kind: 'criterion', criterionId: 'chosen' });
  });

  it('corrects the first wrong selection before a missed option', () => {
    const extra = choice({ incorrectSelectedOptionIds: ['o3', 'o4'] });
    expect(exerciseFocus(extra)).toEqual({ kind: 'extra', optionId: 'o3' });
    expect(checkForReturn(extra, outcomeTurn)).toBe('extra');
    const none = choice({ incorrectSelectedOptionIds: [] });
    expect(exerciseFocus(none)).toEqual({ kind: 'criterion', criterionId: 'chosen' });
    expect(checkForReturn(none, outcomeTurn)).toBe('choice');
  });

  it('attributes nothing when the wrong selections are not attested', () => {
    const unrecorded = choice();
    expect(exerciseFocus(unrecorded)).toBeUndefined();
    expect(checkForReturn(unrecorded, outcomeTurn, onChosen)).toBeUndefined();
  });

  it('has no point when every criterion is met', () => {
    const view = { ...partialOpen, evidence: { ...partialOpen.evidence, criteria: [{ id: 'given', met: true }] } };
    expect(exerciseFocus(view)).toBeUndefined();
    expect(checkForReturn(view, outcomeTurn, onChosen)).toBeUndefined();
  });
});

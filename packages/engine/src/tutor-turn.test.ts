import { describe, expect, it } from 'vitest';
import { explainCountAfter, judgeTutorResponse, type PedagogicalAction, type TutorToolCall, type TutorTurnState } from './tutor-turn';

const study: TutorTurnState = {
  mode: 'study',
  rephrase: false,
  consecutiveOrdinaryExplains: 0,
  internalReads: 0,
  hasRepository: false,
  rejectedResponses: 0,
  learnerRequestedNext: false,
};
const action = (name: PedagogicalAction): TutorToolCall => ({ kind: 'pedagogical', action: name });
const read: TutorToolCall = { kind: 'internal', name: 'read_node' };

describe('judgeTutorResponse', () => {
  it('confirms a single valid pedagogical action and closes the turn', () => {
    for (const name of ['ask', 'explain', 'artifact', 'exercise'] as const) {
      expect(judgeTutorResponse(study, [action(name)])).toMatchObject({ decision: 'confirm_action', action: name });
    }
    expect(judgeTutorResponse(study, [{ kind: 'pedagogical', action: 'next', reason: 'objective_met' }])).toMatchObject({ decision: 'confirm_action', action: 'next' });
  });

  it('refuses a response without a call, with several calls, with an unknown tool or with invalid arguments', () => {
    expect(judgeTutorResponse(study, [])).toMatchObject({ decision: 'reject', reason: 'no_action', rejectedResponses: 1, turnFailed: false });
    expect(judgeTutorResponse(study, [action('explain'), action('ask')])).toMatchObject({ decision: 'reject', reason: 'multiple_calls' });
    expect(judgeTutorResponse(study, [read, action('explain')])).toMatchObject({ decision: 'reject', reason: 'multiple_calls' });
    expect(judgeTutorResponse(study, [read, read])).toMatchObject({ decision: 'reject', reason: 'multiple_calls' });
    expect(judgeTutorResponse(study, [{ kind: 'unknown', name: 'grant_learned' }])).toMatchObject({ decision: 'reject', reason: 'unknown_tool' });
    const invalid = judgeTutorResponse(study, [{ kind: 'pedagogical', action: 'exercise', argumentError: 'level deve essere 1, 2 o 3' }]);
    expect(invalid).toMatchObject({ decision: 'reject', reason: 'invalid_arguments' });
    expect(invalid.decision === 'reject' && invalid.feedback).toContain('level deve essere 1, 2 o 3');
    expect(judgeTutorResponse(study, [{ kind: 'internal', name: 'read_node', argumentError: 'conceptId mancante' }])).toMatchObject({ decision: 'reject', reason: 'invalid_arguments' });
  });

  it('fails the turn at the third refused response, whatever the reasons', () => {
    expect(judgeTutorResponse({ ...study, rejectedResponses: 1 }, [])).toMatchObject({ rejectedResponses: 2, turnFailed: false });
    expect(judgeTutorResponse({ ...study, rejectedResponses: 2 }, [action('explain'), action('ask')])).toMatchObject({ rejectedResponses: 3, turnFailed: true });
    expect(judgeTutorResponse({ ...study, rejectedResponses: 2, internalReads: 5 }, [read])).toMatchObject({ reason: 'read_limit', turnFailed: true });
  });

  it('blocks the fourth ordinary explain in a row but not other actions', () => {
    const afterThree = { ...study, consecutiveOrdinaryExplains: 3 };
    expect(judgeTutorResponse({ ...study, consecutiveOrdinaryExplains: 2 }, [action('explain')])).toMatchObject({ decision: 'confirm_action', consecutiveOrdinaryExplains: 3 });
    const blocked = judgeTutorResponse(afterThree, [action('explain')]);
    expect(blocked).toMatchObject({ decision: 'reject', reason: 'explain_limit' });
    expect(blocked.decision === 'reject' && blocked.feedback).toContain('fai una domanda o proponi un’attività');
    for (const name of ['ask', 'artifact', 'exercise'] as const) {
      expect(judgeTutorResponse(afterThree, [action(name)])).toMatchObject({ decision: 'confirm_action', consecutiveOrdinaryExplains: 0 });
    }
  });

  it('does not count or block explanations asked with «Riformula»', () => {
    const rephrase = { ...study, rephrase: true, consecutiveOrdinaryExplains: 3 };
    expect(judgeTutorResponse(rephrase, [action('explain')])).toMatchObject({ decision: 'confirm_action', consecutiveOrdinaryExplains: 3 });
  });

  it('answers «Riformula» only with an explain: another action is not a rephrasing and goes back to the Tutor', () => {
    const rephrase = { ...study, rephrase: true };
    for (const name of ['ask', 'artifact', 'exercise'] as const) {
      expect(judgeTutorResponse(rephrase, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_rephrase' });
    }
    expect(judgeTutorResponse(rephrase, [{ kind: 'pedagogical', action: 'next', reason: 'objective_met' }])).toMatchObject({ decision: 'reject', reason: 'blocked_in_rephrase' });
    expect(judgeTutorResponse({ ...rephrase, internalReads: 0 }, [read])).toMatchObject({ decision: 'run_internal_tool' });
  });

  it('admits only explain during a clarification, without the ordinary limit', () => {
    const clarification = { ...study, mode: 'clarification' as const, consecutiveOrdinaryExplains: 3 };
    expect(judgeTutorResponse(clarification, [action('explain')])).toMatchObject({ decision: 'confirm_action', consecutiveOrdinaryExplains: 3 });
    for (const name of ['ask', 'artifact', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(clarification, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_clarification' });
    }
  });

  it('answers «Spiegami di nuovo questo» with an explanation only, never a trial, a question or an advancement', () => {
    const again = { ...study, mode: 'explain_again' as const, consecutiveOrdinaryExplains: 3 };
    for (const name of ['explain', 'artifact'] as const) {
      expect(judgeTutorResponse(again, [action(name)])).toMatchObject({ decision: 'confirm_action', action: name });
    }
    for (const name of ['ask', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(again, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_explain_again' });
    }
    expect(judgeTutorResponse(again, [action('explain')])).toMatchObject({ consecutiveOrdinaryExplains: 3 });
  });

  it('answers in preparation with an explanation only: no question, block, trial or advancement, and no explain limit', () => {
    const preparation = { ...study, mode: 'preparation' as const, consecutiveOrdinaryExplains: 3 };
    expect(judgeTutorResponse(preparation, [action('explain')])).toMatchObject({ decision: 'confirm_action', action: 'explain', consecutiveOrdinaryExplains: 3 });
    for (const name of ['ask', 'artifact', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(preparation, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_preparation' });
    }
    expect(explainCountAfter(preparation, 'explain')).toBe(3);
  });

  it('keeps trials and advancement out of the Tutor’s hands during a review', () => {
    const review = { ...study, mode: 'review' as const };
    for (const name of ['ask', 'explain', 'artifact'] as const) {
      expect(judgeTutorResponse(review, [action(name)])).toMatchObject({ decision: 'confirm_action' });
    }
    for (const name of ['exercise', 'next'] as const) {
      expect(judgeTutorResponse(review, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_review' });
    }
    expect(judgeTutorResponse({ ...review, consecutiveOrdinaryExplains: 3 }, [action('explain')])).toMatchObject({ reason: 'explain_limit' });
  });

  it('refuses a next that invents a learner request', () => {
    const next: TutorToolCall = { kind: 'pedagogical', action: 'next', reason: 'learner_request' };
    expect(judgeTutorResponse(study, [next])).toMatchObject({ decision: 'reject', reason: 'next_without_request' });
    expect(judgeTutorResponse({ ...study, learnerRequestedNext: true }, [next])).toMatchObject({ decision: 'confirm_action', action: 'next' });
    expect(judgeTutorResponse(study, [{ kind: 'pedagogical', action: 'next', reason: 'stuck' }])).toMatchObject({ decision: 'confirm_action' });
  });

  it('runs five internal reads per turn, fifteen with a repository, without spending corrections', () => {
    expect(judgeTutorResponse({ ...study, internalReads: 4 }, [read])).toEqual({ decision: 'run_internal_tool', name: 'read_node', internalReads: 5 });
    expect(judgeTutorResponse({ ...study, internalReads: 5 }, [read])).toMatchObject({ decision: 'reject', reason: 'read_limit', rejectedResponses: 1 });
    const withRepository = { ...study, hasRepository: true };
    expect(judgeTutorResponse({ ...withRepository, internalReads: 14 }, [read])).toMatchObject({ decision: 'run_internal_tool', internalReads: 15 });
    expect(judgeTutorResponse({ ...withRepository, internalReads: 15 }, [read])).toMatchObject({ decision: 'reject', reason: 'read_limit' });
  });

  it('honours configured limits', () => {
    const limits = { ordinaryExplains: 1, internalReads: 1, internalReadsWithRepository: 2, rejectedResponses: 1 };
    expect(judgeTutorResponse({ ...study, consecutiveOrdinaryExplains: 1 }, [action('explain')], limits)).toMatchObject({ reason: 'explain_limit', turnFailed: true });
    expect(judgeTutorResponse({ ...study, internalReads: 1 }, [read], limits)).toMatchObject({ reason: 'read_limit' });
  });
});

describe('explainCountAfter', () => {
  it('counts ordinary explains across learner messages and resets on ask, artifact and exercise only', () => {
    let count = 0;
    for (const name of ['explain', 'explain', 'next', 'explain'] as const) {
      count = explainCountAfter({ mode: 'study', rephrase: false, consecutiveOrdinaryExplains: count }, name);
    }
    expect(count).toBe(3);
    expect(explainCountAfter({ mode: 'study', rephrase: false, consecutiveOrdinaryExplains: 3 }, 'ask')).toBe(0);
    expect(explainCountAfter({ mode: 'clarification', rephrase: false, consecutiveOrdinaryExplains: 2 }, 'explain')).toBe(2);
    expect(explainCountAfter({ mode: 'study', rephrase: true, consecutiveOrdinaryExplains: 2 }, 'explain')).toBe(2);
  });
});

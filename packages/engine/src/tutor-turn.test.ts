import { describe, expect, it } from 'vitest';
import { judgeTutorResponse, type PedagogicalAction, type TutorToolCall, type TutorTurnState } from './tutor-turn';

const study: TutorTurnState = {
  mode: 'study',
  rephrase: false,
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

  it('keeps a requested activity on the node, without grading or replacing a recall with a solution', () => {
    const recall = { ...study, mode: { activity: 'retrieval' as const } };
    const example = { ...study, mode: { activity: 'example' as const } };
    for (const turn of [recall, example]) {
      for (const name of ['exercise', 'open_node', 'next'] as const) {
        expect(judgeTutorResponse(turn, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_activity' });
      }
      expect(judgeTutorResponse(turn, [read])).toMatchObject({ decision: 'run_internal_tool' });
    }
    expect(judgeTutorResponse(recall, [action('explain')])).toMatchObject({ decision: 'reject' });
    expect(judgeTutorResponse(recall, [action('ask')])).toMatchObject({ decision: 'confirm_action', action: 'ask' });
    expect(judgeTutorResponse(example, [action('ask')])).toMatchObject({ decision: 'reject' });
    expect(judgeTutorResponse(example, [action('explain')])).toMatchObject({ decision: 'confirm_action', action: 'explain' });
    expect(judgeTutorResponse(example, [action('artifact')])).toMatchObject({ decision: 'confirm_action', action: 'artifact' });
    expect(judgeTutorResponse(recall, [action('artifact')])).toMatchObject({ decision: 'reject', reason: 'blocked_in_activity' });
    // A prediction is the one attempt a block can ask for: any other block would show the answer.
    const prediction = { ...study, mode: { activity: 'prediction' as const } };
    const predict = { kind: 'pedagogical', action: 'artifact', predicts: true } as const;
    expect(judgeTutorResponse(prediction, [predict])).not.toMatchObject({ decision: 'reject' });
    expect(judgeTutorResponse(prediction, [action('artifact')])).toMatchObject({ decision: 'reject', reason: 'blocked_in_activity' });
    expect(judgeTutorResponse(recall, [predict])).toMatchObject({ decision: 'reject', reason: 'blocked_in_activity' });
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

  it('confirms an explain whatever came before it: the code sets no limit on explanations in a row (D9)', () => {
    for (const mode of ['study', 'review'] as const) {
      expect(judgeTutorResponse({ ...study, mode }, [action('explain')])).toEqual({ decision: 'confirm_action', action: 'explain' });
    }
  });

  it('answers «Riformula» only with an explain: another action is not a rephrasing and goes back to the Tutor', () => {
    const rephrase = { ...study, rephrase: true };
    for (const name of ['ask', 'artifact', 'exercise'] as const) {
      expect(judgeTutorResponse(rephrase, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_rephrase' });
    }
    expect(judgeTutorResponse(rephrase, [{ kind: 'pedagogical', action: 'next', reason: 'objective_met' }])).toMatchObject({ decision: 'reject', reason: 'blocked_in_rephrase' });
    expect(judgeTutorResponse({ ...rephrase, internalReads: 0 }, [read])).toMatchObject({ decision: 'run_internal_tool' });
  });

  it('T06: a rephrasing cannot introduce another structured question, even in a review', () => {
    for (const mode of ['study', 'review'] as const) {
      const state = { ...study, mode, rephrase: true };
      expect(judgeTutorResponse(state, [{ kind: 'pedagogical', action: 'explain', asksQuestion: true }])).toMatchObject({ decision: 'reject', reason: 'blocked_in_rephrase' });
      expect(judgeTutorResponse(state, [action('explain')])).toEqual({ decision: 'confirm_action', action: 'explain' });
    }
  });

  it('admits only explain during a clarification', () => {
    const clarification = { ...study, mode: 'clarification' as const };
    expect(judgeTutorResponse(clarification, [action('explain')])).toMatchObject({ decision: 'confirm_action' });
    for (const name of ['ask', 'artifact', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(clarification, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_clarification' });
    }
  });

  it('answers «Spiegami di nuovo questo» with an explanation only, never a trial, a question or an advancement', () => {
    const again = { ...study, mode: 'explain_again' as const };
    for (const name of ['explain', 'artifact'] as const) {
      expect(judgeTutorResponse(again, [action(name)])).toMatchObject({ decision: 'confirm_action', action: name });
    }
    for (const name of ['ask', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(again, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_explain_again' });
    }
  });

  it('T05: the comment on a requested exercise allows explanations and reads but no new task', () => {
    const comment = { ...study, mode: 'exercise_comment' as const };
    expect(judgeTutorResponse(comment, [read])).toMatchObject({ decision: 'run_internal_tool' });
    for (const name of ['explain', 'artifact'] as const) {
      expect(judgeTutorResponse(comment, [action(name)])).toMatchObject({ decision: 'confirm_action', action: name });
    }
    for (const name of ['ask', 'exercise', 'next', 'open_node'] as const) {
      expect(judgeTutorResponse(comment, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_exercise_comment' });
    }
  });

  it('answers in preparation with an explanation only: no question, block, trial or advancement', () => {
    const preparation = { ...study, mode: 'preparation' as const };
    expect(judgeTutorResponse(preparation, [action('explain')])).toMatchObject({ decision: 'confirm_action', action: 'explain' });
    for (const name of ['ask', 'artifact', 'exercise', 'next'] as const) {
      expect(judgeTutorResponse(preparation, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_preparation' });
    }
  });

  it('keeps trials and advancement out of the Tutor’s hands during a review', () => {
    const review = { ...study, mode: 'review' as const };
    for (const name of ['ask', 'explain', 'artifact'] as const) {
      expect(judgeTutorResponse(review, [action(name)])).toMatchObject({ decision: 'confirm_action' });
    }
    for (const name of ['exercise', 'next'] as const) {
      expect(judgeTutorResponse(review, [action(name)])).toMatchObject({ decision: 'reject', reason: 'blocked_in_review' });
    }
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
    const limits = { internalReads: 1, internalReadsWithRepository: 2, rejectedResponses: 1 };
    expect(judgeTutorResponse({ ...study, internalReads: 1 }, [read], limits)).toMatchObject({ reason: 'read_limit', turnFailed: true });
  });
});

// I05: the pool diagnostics reload for the facts that can change them and when the stream resynchronises, and for no other fact.
import { describe, expect, it } from 'vitest';
import { nextPoolRevisions } from '../apps/web/app/tester-pool-events';

describe('nextPoolRevisions', () => {
  const start = new Map([['p1', 2]]);

  it.each(['exercise_item_retired', 'exercise_preparation_failed', 'exercise_evaluation_contested', 'exercise_clarification_requested', 'session_switched', 'exercise_target_review_required'])(
    'advances the revision of the project for %s', (type) => {
      expect(nextPoolRevisions(start, { kind: 'event', projectId: 'p1', type }).get('p1')).toBe(3);
    });

  it('keeps the same map for the conversation and for an answer being submitted, so that nothing reloads', () => {
    expect(nextPoolRevisions(start, { kind: 'event', projectId: 'p1', type: 'conversation_updated' })).toBe(start);
    expect(nextPoolRevisions(start, { kind: 'event', projectId: 'p1', type: 'exercise_answer_submitted' })).toBe(start);
  });

  it('advances the revision on a resynchronisation, which announces no fact', () => {
    expect(nextPoolRevisions(start, { kind: 'resync', projectId: 'p1' }).get('p1')).toBe(3);
  });
});

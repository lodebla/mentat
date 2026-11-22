// FIX2I10: the tester Elo panels reload for the facts that can change them and also when the stream recovers by resynchronising, which delivers no fact.
import { describe, expect, it } from 'vitest';
import { nextEloRevisions } from '../apps/web/app/tester-elo-events';

describe('nextEloRevisions', () => {
  const start = new Map([['p1', 3]]);

  it('advances the revision of the project of an event that can change the reading, and of no other', () => {
    expect(nextEloRevisions(start, { kind: 'event', projectId: 'p1', type: 'exercise_evaluation_contested' }).get('p1')).toBe(4);
    expect(nextEloRevisions(start, { kind: 'event', projectId: 'p2', type: 'exercise_evaluation_contested' }).get('p2')).toBe(1);
    expect(nextEloRevisions(start, { kind: 'event', projectId: 'p2', type: 'exercise_evaluation_contested' }).get('p1')).toBe(3);
  });

  it('keeps the same map for an ordinary fact, so that nothing reloads', () => {
    expect(nextEloRevisions(start, { kind: 'event', projectId: 'p1', type: 'conversation_updated' })).toBe(start);
  });

  it('advances the revision when the stream recovers by a resynchronisation: the snapshot it applies may hold facts that no event announces', () => {
    expect(nextEloRevisions(start, { kind: 'resync', projectId: 'p1' }).get('p1')).toBe(4);
    expect(nextEloRevisions(new Map(), { kind: 'resync', projectId: 'p1' }).get('p1')).toBe(1);
  });
});

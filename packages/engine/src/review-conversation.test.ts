import { describe, expect, it } from 'vitest';
import { reviewConversationScope, type ReviewConversationInput } from './review-conversation';

const now = new Date('2026-11-27T10:00:00.000Z');
const before = '2026-11-20T10:00:00.000Z';
const after = '2026-12-20T10:00:00.000Z';

// basics → joins → reports; «other» stands apart. The review plans joins only.
const roadmap: ReviewConversationInput['roadmap'] = {
  concepts: [
    { id: 'basics', prerequisiteIds: [] },
    { id: 'other', prerequisiteIds: [] },
    { id: 'joins', prerequisiteIds: ['basics'] },
    { id: 'reports', prerequisiteIds: ['joins'] },
  ],
  targets: [
    { id: 'b1', conceptId: 'basics', revision: '1' },
    { id: 'b2', conceptId: 'basics', revision: '1' },
    { id: 'o1', conceptId: 'other', revision: '1' },
    { id: 'j1', conceptId: 'joins', revision: '1' },
    { id: 'r1', conceptId: 'reports', revision: '1' },
  ],
};

function input(overrides: Partial<ReviewConversationInput> = {}): ReviewConversationInput {
  return {
    roadmap,
    reviewConceptIds: ['joins'],
    concepts: [
      { conceptId: 'basics', progress: 'learned' },
      { conceptId: 'other', progress: 'learned' },
      { conceptId: 'joins', progress: 'learned' },
      { conceptId: 'reports', progress: 'learning' },
    ],
    targets: [
      { targetId: 'b1', needsVerification: false },
      { targetId: 'b2', needsVerification: false },
      { targetId: 'o1', needsVerification: false },
      { targetId: 'j1', needsVerification: false },
    ],
    memory: [
      { targetId: 'b1', targetRevision: '1', dueAt: before },
      { targetId: 'b2', targetRevision: '1', dueAt: after },
      { targetId: 'o1', targetRevision: '1', dueAt: before },
      { targetId: 'j1', targetRevision: '1', dueAt: before },
    ],
    now,
    ...overrides,
  };
}

describe('reviewConversationScope', () => {
  it('lists the learned prerequisites of the planned concepts with a target due by now, and only those targets', () => {
    expect(reviewConversationScope(input()).prerequisites).toEqual([
      { conceptId: 'basics', targets: [{ targetId: 'b1', targetRevision: '1', reason: 'due', dueAt: before }] },
    ]);
  });

  it('follows indirect prerequisites and lists a target to reconfirm even without a due date', () => {
    const scope = reviewConversationScope(input({
      reviewConceptIds: ['reports'],
      targets: [{ targetId: 'b1', needsVerification: false }, { targetId: 'b2', needsVerification: true }, { targetId: 'j1', needsVerification: false }],
      memory: [{ targetId: 'b1', targetRevision: '1', dueAt: after }, { targetId: 'j1', targetRevision: '1', dueAt: before }],
    }));
    expect(scope.prerequisites).toEqual([
      { conceptId: 'basics', targets: [{ targetId: 'b2', targetRevision: '1', reason: 'needs_verification', dueAt: null }] },
      { conceptId: 'joins', targets: [{ targetId: 'j1', targetRevision: '1', reason: 'due', dueAt: before }] },
    ]);
  });

  it('leaves out prerequisites not learned, unrelated concepts and memory of an older revision', () => {
    const scope = reviewConversationScope(input({
      concepts: [{ conceptId: 'basics', progress: 'learning' }, { conceptId: 'other', progress: 'learned' }, { conceptId: 'joins', progress: 'learned' }],
    }));
    expect(scope.prerequisites).toEqual([]);
    expect(reviewConversationScope(input({ memory: [{ targetId: 'b1', targetRevision: '0', dueAt: before }] })).prerequisites).toEqual([]);
  });

  it('lets the Tutor address the planned concepts and the prerequisites to revisit, never another node', () => {
    expect(reviewConversationScope(input()).conceptIds).toEqual(['joins', 'basics']);
    expect(reviewConversationScope(input()).conceptIds).not.toContain('other');
  });
});

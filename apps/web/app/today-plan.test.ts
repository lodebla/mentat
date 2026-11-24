import { describe, expect, it } from 'vitest';
import type { LearningSession, ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { openSessions, reviewCardTitle } from './today-plan';

const projectId = '00000000-0000-4000-8000-0000000000a1';
const reviewSessionId = '00000000-0000-4000-8000-0000000000b1';
const studySessionId = '00000000-0000-4000-8000-0000000000c1';
const session = (sessionId: string, kind: LearningSession['kind'], status: LearningSession['status']): LearningSession => ({
  sessionId, nodeId: 'joins', status, kind, activationVersion: 1, startedAt: '2026-02-01T08:00:00.000Z', activatedAt: '2026-02-01T08:00:00.000Z', activities: [],
});
// Yesterday's ordinary review, left half done.
const yesterdays: ReviewSessionView = {
  reviewId: '00000000-0000-4000-8000-0000000000d1', sessionId: reviewSessionId, planDay: '2026-02-01', mode: 'ordinary', status: 'started', version: 2, position: 1,
  estimatedSeconds: 90, currentExerciseId: null, endReason: null,
  items: [{ targetId: 't1', targetRevision: '1', conceptId: 'joins', level: 2, reason: 'due', estimatedDurationSeconds: 45, state: 'current', exerciseId: null }],
  resumeSession: null,
};
// Today's plan: its sessions are today's only.
const today: ReviewPlanView = {
  version: 9, planDay: '2026-02-02', calculatedAt: '2026-02-02T08:00:00.000Z', budgetSeconds: 600, timeZone: 'UTC', totalEstimatedSeconds: 0, projects: [],
  emptyReason: 'queue_empty', quickReviewAvailable: true, quickReviewProjectId: projectId, sessions: [], reentry: null, returnPlan: null, distributedReviews: [],
};
const snapshot = (status: LearningSession['status']) => ({
  projectId, topic: 'SQL ripasso', review: yesterdays,
  focus: { projectId, activationVersion: 2, activeSessionId: status === 'active' ? reviewSessionId : null, sessions: [session(studySessionId, 'study', 'suspended'), session(reviewSessionId, 'review', status)], availability: [], access: [] },
});

// FIX2V04, regression 3: a review session left open on an earlier day is still a session the learner can reach from «Oggi».
describe('the sessions «Oggi» lists', () => {
  it('keeps a review session left open on an earlier day, active or suspended, to be opened in its project', () => {
    for (const status of ['active', 'suspended'] as const) {
      expect(openSessions([snapshot(status)], today).map(({ sessionId, mode, command }) => ({ sessionId, mode, command }))).toEqual([
        { sessionId: studySessionId, mode: null, command: null },
        { sessionId: reviewSessionId, mode: 'ordinary', command: null },
      ]);
    }
  });
});

// V11: the review card of «Oggi» has the ordinary title on every day, a return's included.
describe('the title of a review card', () => {
  const item = (targetId: string, conceptId: string) => ({ targetId, targetRevision: '1', conceptId, level: 2 as const, reason: 'due' as const, estimatedDurationSeconds: 45 });
  it('counts distinct concepts and rounds the estimate up', () => {
    expect(reviewCardTitle('System Design', { items: [item('r1', 'replicas'), item('s1', 'sharding')], estimatedSeconds: 90 })).toBe('Review · System Design · 2 concetti · ~2 min');
    expect(reviewCardTitle('SQL', { items: [item('t1', 'joins'), item('t2', 'joins')], estimatedSeconds: 61 })).toBe('Review · SQL · 1 concetto · ~2 min');
    expect(reviewCardTitle('SQL', { items: [item('t1', 'joins')], estimatedSeconds: 45 })).toBe('Review · SQL · 1 concetto · ~1 min');
  });
});

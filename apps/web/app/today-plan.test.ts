import { describe, expect, it } from 'vitest';
import type { LearningSession, ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { notNowKey, openSessions, reviewCardTitle, studySessionControl, todayCards } from './today-plan';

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
  it('counts distinct nodes and rounds the estimate up', () => {
    expect(reviewCardTitle('System Design', { items: [item('r1', 'replicas'), item('s1', 'sharding')], estimatedSeconds: 90 })).toBe('Ripasso · System Design · 2 nodi · ~2 min');
    expect(reviewCardTitle('SQL', { items: [item('t1', 'joins'), item('t2', 'joins')], estimatedSeconds: 61 })).toBe('Ripasso · SQL · 1 nodo · ~2 min');
    expect(reviewCardTitle('SQL', { items: [item('t1', 'joins')], estimatedSeconds: 45 })).toBe('Ripasso · SQL · 1 nodo · ~1 min');
  });
});

// V11 (review M1/L1): a suspended study session is resumed from «Oggi»; an active one is only opened.
describe('the control of a study session in «Oggi»', () => {
  it('resumes a suspended session and opens an active one', () => {
    expect(studySessionControl({ topic: 'SQL ripasso', status: 'suspended' })).toEqual({ kind: 'resume', label: 'Riprendi la sessione di studio di SQL ripasso' });
    expect(studySessionControl({ topic: 'SQL ripasso', status: 'active' })).toEqual({ kind: 'open', label: 'Riprendi lo studio di SQL ripasso' });
  });
});

// V11 (review L2/L3): what «Non ora» leaves on the page: the other cards, their total, the quick session.
describe('the cards of «Oggi» after «Non ora»', () => {
  const other = '00000000-0000-4000-8000-0000000000a2';
  const entry = (id: string, seconds: number) => ({ projectId: id, reviewId: id, status: 'proposed' as const, estimatedSeconds: seconds, items: [] });
  const plan: ReviewPlanView = { ...today, totalEstimatedSeconds: 150, projects: [entry(projectId, 90), entry(other, 60)], emptyReason: null };
  it('shows the quick session in the card of the head project, and below the plan once that card is hidden', () => {
    expect(todayCards(plan, new Set())).toEqual({ cards: plan.projects, estimatedSeconds: 150, quickInCard: projectId, quickOutside: false });
    expect(todayCards(plan, new Set([notNowKey(plan.planDay, projectId)]))).toEqual({ cards: [plan.projects[1]], estimatedSeconds: 60, quickInCard: null, quickOutside: true });
  });
  it('never hides a started review', () => {
    const started = { ...plan, projects: [{ ...entry(projectId, 90), status: 'started' as const }] };
    expect(todayCards(started, new Set([notNowKey(plan.planDay, projectId)])).cards).toEqual(started.projects);
  });
});

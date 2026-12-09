import { describe, expect, it } from 'vitest';
import type { ReviewPlanView, ReviewSessionView } from '@mentat/contract';
import { distributionSentences, reviewPanel } from './review-session';

const projectId = '00000000-0000-4000-8000-0000000000a1';
const reviewSessionId = '00000000-0000-4000-8000-0000000000b1';
const studySessionId = '00000000-0000-4000-8000-0000000000c1';
const item = { targetId: 't1', targetRevision: '1', conceptId: 'joins', level: 2 as const, reason: 'due' as const, estimatedDurationSeconds: 45 };
const review = (planDay: string, status: ReviewSessionView['status']): ReviewSessionView => ({
  reviewId: '00000000-0000-4000-8000-0000000000d1', sessionId: reviewSessionId, planDay, mode: 'ordinary', status, version: 3, position: 1, estimatedSeconds: 45,
  currentExerciseId: null, endReason: status === 'completed' ? 'plan_completed' : null,
  items: [{ ...item, state: status === 'completed' ? 'verified' : 'current', exerciseId: '00000000-0000-4000-8000-0000000000e1' }],
  resumeSession: { sessionId: studySessionId, nodeId: 'joins' },
});
const plan = (planDay: string, status: ReviewPlanView['projects'][number]['status'] | null): ReviewPlanView => ({
  version: 7, planDay, calculatedAt: `${planDay}T08:00:00.000Z`, budgetSeconds: 600, timeZone: 'UTC', totalEstimatedSeconds: status ? 45 : 0,
  projects: status ? [{ projectId, reviewId: '00000000-0000-4000-8000-0000000000d2', status, estimatedSeconds: 45, items: [item] }] : [],
  emptyReason: status ? null : 'queue_empty', quickReviewAvailable: true, quickReviewProjectId: projectId, sessions: [], reentry: null, returnPlan: null, distributedReviews: [],
});

// FIXV03, finding 11: the closing summary belongs to the review of the current plan day; driving a review needs its session to be active.
describe('what the review panel of a project shows', () => {
  it('keeps today’s summary, with its outcomes, after the learner went back to studying', () => {
    const done = review('2026-02-02', 'completed');
    expect(reviewPanel({ projectId, review: done, plan: plan('2026-02-02', 'completed'), activeSessionId: studySessionId })).toEqual({ kind: 'summary', review: done });
    expect(reviewPanel({ projectId, review: done, plan: plan('2026-02-02', 'completed'), activeSessionId: reviewSessionId })).toEqual({ kind: 'summary', review: done });
  });

  it('offers today’s proposal over yesterday’s completed review, even while that review is still the active session', () => {
    const offer = plan('2026-02-03', 'proposed');
    expect(reviewPanel({ projectId, review: review('2026-02-02', 'completed'), plan: offer, activeSessionId: reviewSessionId }))
      .toEqual({ kind: 'proposal', proposal: offer.projects[0] });
    expect(reviewPanel({ projectId, review: review('2026-02-02', 'completed'), plan: plan('2026-02-03', null), activeSessionId: reviewSessionId })).toBeNull();
  });

  it('keeps the summary of the active session’s completed review while the plan is not read yet', () => {
    const done = review('2026-02-02', 'completed');
    expect(reviewPanel({ projectId, review: done, plan: null, activeSessionId: reviewSessionId })).toEqual({ kind: 'summary', review: done });
    expect(reviewPanel({ projectId, review: done, plan: null, activeSessionId: studySessionId })).toBeNull();
  });

  it('drives a started review only while its session is the active one; otherwise the plan offers to reopen it', () => {
    const started = review('2026-02-02', 'started');
    const today = plan('2026-02-02', 'started');
    expect(reviewPanel({ projectId, review: started, plan: today, activeSessionId: reviewSessionId })).toEqual({ kind: 'in_progress', review: started });
    expect(reviewPanel({ projectId, review: started, plan: null, activeSessionId: reviewSessionId })).toEqual({ kind: 'in_progress', review: started });
    expect(reviewPanel({ projectId, review: started, plan: today, activeSessionId: studySessionId })).toEqual({ kind: 'proposal', proposal: today.projects[0] });
  });
});

// V11 (review L4): the closing words on the other reviews of a return, the ones within the horizon apart from those left in the queue.
describe('the words on the distributed reviews', () => {
  it('lists the concepts as «A, B e C» and says «nei prossimi giorni» only for the reviews within the horizon', () => {
    expect(distributionSentences(['Repliche'], [])).toEqual(['Gli altri ripassi di Repliche arrivano nei prossimi giorni, nel tempo che hai scelto per il ripasso.']);
    expect(distributionSentences(['Repliche', 'Sharding', 'Indici'], [])).toEqual(['Gli altri ripassi di Repliche, Sharding e Indici arrivano nei prossimi giorni, nel tempo che hai scelto per il ripasso.']);
    expect(distributionSentences([], ['Repliche', 'Sharding'])).toEqual(['Altri ripassi di Repliche e Sharding restano in coda e tornano quando c’è posto nel tempo per il ripasso.']);
    expect(distributionSentences([], []).join(' ')).not.toMatch(/nei prossimi giorni/);
    expect(distributionSentences(['Repliche'], ['Sharding'])).toHaveLength(2);
  });
});

import { describe, expect, it } from 'vitest';
import { composeReviewPlan, QUICK_REVIEW_SECONDS, reviewPlanDay, selectContinuationReview, selectQuickReview } from './index.js';
import type { ReviewPlanCandidate, ReviewPlanItem } from './index.js';

const now = new Date('2026-03-10T09:00:00.000Z');
const DAY = 86_400_000;

function candidate(projectId: string, targetId: string, overrides: Partial<ReviewPlanCandidate> = {}): ReviewPlanCandidate {
  return {
    projectId,
    targetId,
    targetRevision: '1',
    conceptId: `${targetId}-concept`,
    level: 2,
    recallOnly: true,
    estimatedDurationSeconds: 60,
    dueAt: new Date(now.getTime() - DAY).toISOString(),
    lastRecallAt: new Date(now.getTime() - 5 * DAY).toISOString(),
    needsVerification: false,
    archived: false,
    hasActiveExercise: false,
    isBeingEvaluated: false,
    ...overrides,
  };
}

/** Lateness over the interval: one day late on a four-day interval is 0.25. */
function late(daysLate: number, intervalDays: number): Pick<ReviewPlanCandidate, 'dueAt' | 'lastRecallAt'> {
  const dueAt = now.getTime() - daysLate * DAY;
  return { dueAt: new Date(dueAt).toISOString(), lastRecallAt: new Date(dueAt - intervalDays * DAY).toISOString() };
}

describe('composeReviewPlan', () => {
  it('orders reconfirmations, then the larger relative lateness, then targetId across projects, within the budget', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 300, reservedSeconds: 0,
      candidates: [
        candidate('project-b', 'b-late', late(1, 2)),
        candidate('project-a', 'a-reconfirm', { dueAt: null, lastRecallAt: null, needsVerification: true, level: 3, recallOnly: false, estimatedDurationSeconds: 90 }),
        candidate('project-a', 'a-slightly-late', late(1, 10)),
        candidate('project-b', 'same', late(1, 4)),
        candidate('project-a', 'same', late(1, 4)),
      ],
    });

    expect(plan.items.map(({ projectId, targetId }) => `${projectId}/${targetId}`)).toEqual([
      'project-a/a-reconfirm', 'project-b/b-late', 'project-a/same', 'project-b/same',
    ]);
    expect(plan.items.map(({ reason }) => reason)).toEqual(['needs_verification', 'due', 'due', 'due']);
    expect(plan.totalEstimatedSeconds).toBe(270);
    expect(plan.totalEstimatedSeconds).toBeLessThanOrEqual(plan.budgetSeconds);
    // The real need stays whole for the metrics: what did not fit is kept, never shown as a proposal.
    expect(plan.need.find((need) => need.targetId === 'a-slightly-late')).toMatchObject({ projectId: 'project-a', reason: 'due', plannable: true, proposed: false });
    expect(plan.need).toHaveLength(5);
  });

  it('proposes due targets and targets to reconfirm without a due date, never archived or engaged ones nor ones not yet due', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 3_600, reservedSeconds: 0,
      candidates: [
        candidate('p', 'due'),
        candidate('p', 'reconfirm-without-due', { dueAt: null, lastRecallAt: null, needsVerification: true }),
        candidate('p', 'not-yet-due', { dueAt: new Date(now.getTime() + DAY).toISOString() }),
        candidate('p', 'archived', { archived: true }),
        candidate('p', 'shown', { hasActiveExercise: true }),
        candidate('p', 'evaluating', { isBeingEvaluated: true }),
      ],
    });

    expect(plan.items.map(({ targetId }) => targetId).sort()).toEqual(['due', 'reconfirm-without-due']);
    expect(plan.need.map(({ targetId }) => targetId).sort()).toEqual(['due', 'reconfirm-without-due']);
  });

  it('keeps a candidate with no ready item in the need, out of the proposals, and spends only what the started reviews left', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 600, reservedSeconds: 540,
      candidates: [
        candidate('p', 'no-item', { estimatedDurationSeconds: null }),
        candidate('p', 'too-long', { ...late(3, 1), estimatedDurationSeconds: 90 }),
        candidate('p', 'fits', late(1, 2)),
      ],
    });

    expect(plan.availableSeconds).toBe(60);
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['fits']);
    expect(plan.need.find((need) => need.targetId === 'no-item')).toMatchObject({ plannable: false, proposed: false });
    expect(plan.need.find((need) => need.targetId === 'too-long')).toMatchObject({ plannable: true, proposed: false });
  });

  it('gives an empty plan within the budget when nothing needs a review, and nothing when the day is already spent', () => {
    const empty = composeReviewPlan({ now, timeZone: null, budgetSeconds: 600, reservedSeconds: 0, candidates: [] });
    expect(empty).toMatchObject({ items: [], need: [], totalEstimatedSeconds: 0, budgetSeconds: 600, availableSeconds: 600 });
    const spent = composeReviewPlan({ now, timeZone: null, budgetSeconds: 300, reservedSeconds: 420, candidates: [candidate('p', 'due')] });
    expect(spent).toMatchObject({ items: [], totalEstimatedSeconds: 0, availableSeconds: 0 });
    expect(spent.need).toHaveLength(1);
  });

  it('dates the plan in the learner time zone, UTC when none is configured or it is not a valid zone', () => {
    const lateEvening = new Date('2026-03-10T23:30:00.000Z');
    expect(reviewPlanDay(lateEvening, 'Europe/Rome')).toEqual({ planDay: '2026-03-11', timeZone: 'Europe/Rome' });
    expect(reviewPlanDay(lateEvening, null)).toEqual({ planDay: '2026-03-10', timeZone: 'UTC' });
    expect(reviewPlanDay(lateEvening, 'Not/AZone')).toEqual({ planDay: '2026-03-10', timeZone: 'UTC' });
    const plan = composeReviewPlan({ now: lateEvening, timeZone: 'Europe/Rome', budgetSeconds: 600, reservedSeconds: 0, candidates: [] });
    expect(plan).toMatchObject({ planDay: '2026-03-11', timeZone: 'Europe/Rome', calculatedAt: lateEvening.toISOString() });
  });
});

function queued(projectId: string, targetId: string, seconds = 60): ReviewPlanItem {
  return { projectId, targetId, targetRevision: '1', conceptId: `${targetId}-concept`, level: 2, recallOnly: true, reason: 'due', estimatedDurationSeconds: seconds };
}

describe('selectQuickReview (V04)', () => {
  it('takes one or two reviews from the head of the queue of the first project only, within two minutes', () => {
    const queue = [queued('a', 'a1'), queued('b', 'b1'), queued('a', 'a2'), queued('a', 'a3')];
    expect(QUICK_REVIEW_SECONDS).toBe(120);
    expect(selectQuickReview(queue)).toMatchObject({ projectId: 'a', items: [{ targetId: 'a1' }, { targetId: 'a2' }], estimatedSeconds: 120 });
    // The second review would pass two minutes: only the first is taken, in queue order.
    expect(selectQuickReview([queued('a', 'a1', 90), queued('a', 'a2', 40)])).toMatchObject({ items: [{ targetId: 'a1' }], estimatedSeconds: 90 });
    expect(selectQuickReview([queued('a', 'a1', 30), queued('a', 'a2', 30), queued('a', 'a3', 30)])?.items).toHaveLength(2);
  });

  it('offers nothing when the first review of the head project does not fit, instead of skipping to a shorter one of lower priority', () => {
    expect(selectQuickReview([queued('a', 'a1', 121), queued('a', 'a2', 30), queued('b', 'b1', 30)])).toBeNull();
    expect(selectQuickReview([])).toBeNull();
  });
});

describe('selectContinuationReview (V04)', () => {
  it('takes at least the first review of the project the learner chose, then as many as the day budget holds, never a target already reviewed', () => {
    const queue = [queued('a', 'a1'), queued('b', 'b1'), queued('a', 'a2'), queued('a', 'a3'), queued('a', 'a4')];
    expect(selectContinuationReview(queue, 'a', 120, ['a1'])).toMatchObject({ projectId: 'a', items: [{ targetId: 'a2' }, { targetId: 'a3' }], estimatedSeconds: 120 });
    expect(selectContinuationReview([queued('a', 'long', 300)], 'a', 60, [])).toMatchObject({ items: [{ targetId: 'long' }] });
    expect(selectContinuationReview(queue, 'a', 60, ['a1', 'a2', 'a3', 'a4'])).toBeNull();
    expect(selectContinuationReview(queue, 'c', 60, [])).toBeNull();
  });
});

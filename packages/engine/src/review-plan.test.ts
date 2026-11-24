import { describe, expect, it } from 'vitest';
import { composeReviewPlan, conceptPrerequisites, QUICK_REVIEW_SECONDS, REENTRY_SAMPLE_SECONDS, reviewPlanDay, selectContinuationReview, selectQuickReview } from './index.js';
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

describe('conceptPrerequisites (V07)', () => {
  const concepts = [
    { id: 'foundations', prerequisiteIds: [] },
    { id: 'basics', prerequisiteIds: ['foundations'] },
    { id: 'joins', prerequisiteIds: ['basics', 'sets'] },
    { id: 'sets', prerequisiteIds: ['foundations'] },
    { id: 'indexes', prerequisiteIds: [] },
    { id: 'loop-a', prerequisiteIds: ['loop-b'] },
    { id: 'loop-b', prerequisiteIds: ['loop-a'] },
  ];

  it('lists the direct and indirect prerequisites of a node, never the node itself nor unrelated concepts', () => {
    expect([...conceptPrerequisites(concepts, 'joins')].sort()).toEqual(['basics', 'foundations', 'sets']);
    expect(conceptPrerequisites(concepts, 'indexes')).toEqual([]);
    expect(conceptPrerequisites(concepts, 'unknown')).toEqual([]);
    expect(conceptPrerequisites(concepts, 'loop-a')).toEqual(['loop-b']);
  });
});

describe('composeReviewPlan at a return after a significant pause (V07)', () => {
  const equal = late(2, 4);

  it('samples one recall per concept on its priority target, puts the prerequisites of the reference node first, then the ordinary global order', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 600, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: ['basics', 'foundations'] },
      candidates: [
        candidate('p', 'y1', { ...equal, conceptId: 'foundations' }),
        candidate('p', 'z1', { ...equal, conceptId: 'basics' }),
        candidate('p', 'z2', { ...equal, conceptId: 'basics' }),
        candidate('p', 'm1', { ...equal, conceptId: 'joins' }),
        candidate('p', 'a1', { ...equal, conceptId: 'indexes' }),
        candidate('p', 'a2', { ...equal, conceptId: 'indexes', isBeingEvaluated: true }),
        // Same concept id in another project: another concept, and never a prerequisite of the reference node.
        candidate('q', 'b0', { ...equal, conceptId: 'basics' }),
      ],
    });
    expect(plan.items.map(({ projectId, targetId }) => `${projectId}/${targetId}`)).toEqual(['p/y1', 'p/z1', 'p/a1', 'q/b0', 'p/m1']);
    // The need stays whole: the second target of a sampled concept is left in the queue, never certified.
    expect(plan.need.find((entry) => entry.targetId === 'z2')).toMatchObject({ plannable: true, proposed: false });
    expect(plan.samplesWithoutItem).toEqual([]);
  });

  it('keeps the priority target of a concept even when it has no ready item: no other target of the concept replaces it, and it is asked for', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 600, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: ['basics'] },
      candidates: [
        candidate('p', 'z1', { ...late(3, 4), conceptId: 'basics', estimatedDurationSeconds: null }),
        candidate('p', 'z2', { ...equal, conceptId: 'basics' }),
        candidate('p', 'm1', { ...equal, conceptId: 'joins' }),
      ],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['m1']);
    expect(plan.samplesWithoutItem).toEqual([{ projectId: 'p', targetId: 'z1', targetRevision: '1', conceptId: 'basics', level: 2, recallOnly: true }]);
  });

  it('asks Exercises only for the samples the budget lets in: a sample without an item takes the place of the shortest ready estimate', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 120, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: [] },
      candidates: [
        candidate('p', 'a1', { ...equal, conceptId: 'alpha', estimatedDurationSeconds: null }),
        candidate('p', 'b1', { ...equal, conceptId: 'beta', estimatedDurationSeconds: 45 }),
        candidate('p', 'c1', { ...equal, conceptId: 'gamma', estimatedDurationSeconds: null }),
        candidate('p', 'd1', { ...equal, conceptId: 'delta', estimatedDurationSeconds: null }),
      ],
    });
    // a1 (45 s placed) + b1 (45 s) fit 120 s; c1 and d1 would not: no generation is asked for them.
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['b1']);
    expect(plan.samplesWithoutItem.map(({ targetId }) => targetId)).toEqual(['a1']);
    expect(plan.need.find((entry) => entry.targetId === 'a1')).toMatchObject({ plannable: false, proposed: false });
  });

  it('places a sample at REENTRY_SAMPLE_SECONDS when no ready item gives an estimate', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 90, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: [] },
      candidates: ['a1', 'b1', 'c1'].map((id, index) => candidate('p', id, { ...equal, conceptId: `c${index}`, estimatedDurationSeconds: null })),
    });
    expect(REENTRY_SAMPLE_SECONDS).toBe(60);
    expect(plan.items).toEqual([]);
    expect(plan.samplesWithoutItem.map(({ targetId }) => targetId)).toEqual(['a1']);
  });

  it('never samples a target no item can come for: the next target of the concept is the sample, or the concept takes no place', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 90, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: [] },
      candidates: [
        candidate('p', 'a1', { ...equal, conceptId: 'alpha', estimatedDurationSeconds: null, itemObtainable: false }),
        candidate('p', 'a2', { ...equal, conceptId: 'alpha', estimatedDurationSeconds: 45 }),
        candidate('p', 'b1', { ...equal, conceptId: 'beta', estimatedDurationSeconds: null, itemObtainable: false }),
        candidate('p', 'c1', { ...equal, conceptId: 'gamma', estimatedDurationSeconds: 45 }),
      ],
    });
    // a2 stands in for a1; beta has no sample and no place, so c1 still fits the 90 s.
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['a2', 'c1']);
    expect(plan.samplesWithoutItem).toEqual([]);
  });

  it('stays within the budget left: the prerequisites first, then what still fits in the ordinary order', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 120, reservedSeconds: 0,
      reentry: { projectId: 'joins-project', prerequisiteConceptIds: ['basics'] },
      candidates: [
        candidate('indexes-project', 'a1', { ...equal, conceptId: 'alpha', estimatedDurationSeconds: 45 }),
        candidate('indexes-project', 'b1', { ...equal, conceptId: 'beta', estimatedDurationSeconds: 45 }),
        candidate('joins-project', 'j1', { ...equal, conceptId: 'joins', estimatedDurationSeconds: 45 }),
        candidate('joins-project', 'z1', { ...equal, conceptId: 'basics', estimatedDurationSeconds: 45 }),
      ],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['z1', 'a1']);
    expect(plan.totalEstimatedSeconds).toBe(90);
  });

  it('without a reference node keeps the ordinary order, still one recall per concept', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 600, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: [] },
      candidates: [
        candidate('p', 'b', { ...equal, conceptId: 'c1' }),
        candidate('p', 'a', { ...equal, conceptId: 'c1' }),
        candidate('p', 'c', { ...equal, conceptId: 'c2' }),
      ],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['a', 'c']);
  });
});

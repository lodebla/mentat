import { describe, expect, it } from 'vitest';
import { composeReviewPlan, conceptPrerequisites, distributeReentryReviews, QUICK_REVIEW_SECONDS, REENTRY_SAMPLE_SECONDS, reentryDistributionOnDay, reviewPlanDay, selectContinuationReview, selectQuickReview } from './index.js';
import type { ReviewPlanCandidate, ReviewPlanItem } from './index.js';

const now = new Date('2026-03-10T09:00:00.000Z');
const DAY = 86_400_000;

it('alternates a declared contrast only among recalls already covered by the same budget', () => {
  const options = { now, timeZone: null, budgetSeconds: 180, reservedSeconds: 0,
    candidates: [candidate('p','a1',{ conceptId: 'A', contrastWith: 'B' }), candidate('p','a2',{ conceptId: 'A', contrastWith: 'B' }),
      candidate('p','b1',{ conceptId: 'B' }),candidate('p','b2',{ conceptId: 'B' })] };
  const order = (plan: ReturnType<typeof composeReviewPlan>) => plan.items.map((item) => item.targetId);
  expect(order(composeReviewPlan(options))).toEqual(['a1','b1','a2']);
  expect(order(composeReviewPlan({ ...options, budgetSeconds: 120 }))).toEqual(['a1','a2']);
  expect(order(composeReviewPlan({ ...options, priorityConcepts: new Set(['p\0A']) }))).toEqual(['a1','a2','b1']);
});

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

describe('reviewPlanDay across a change of time zone (TZ)', () => {
  const day = (iso: string, timeZone: string | null, published: { planDay: string; timeZone: string } | null) => reviewPlanDay(new Date(iso), timeZone, published).planDay;

  it('eastward: the plan of the old zone lasts until its midnight, then the new zone is on the next date, never a second plan or a gap', () => {
    // New York → Rome at 20:00 in New York (02:00 of 3 January in Rome), with the plan of 2 January in New York.
    const plan = { planDay: '2026-01-02', timeZone: 'America/New_York' };
    expect(reviewPlanDay(new Date('2026-01-03T01:00:00.000Z'), 'Europe/Rome', plan)).toEqual({ planDay: '2026-01-02', timeZone: 'America/New_York' });
    expect(day('2026-01-03T04:59:59.999Z', 'Europe/Rome', plan)).toBe('2026-01-02');
    expect(reviewPlanDay(new Date('2026-01-03T05:00:00.000Z'), 'Europe/Rome', plan)).toEqual({ planDay: '2026-01-03', timeZone: 'Europe/Rome' });
  });

  it('westward: the plan lasts until midnight of the new zone, never repeating its date', () => {
    // Rome → New York at 23:30 in Rome (17:30 in New York), with the plan of 2 January in Rome.
    const plan = { planDay: '2026-01-02', timeZone: 'Europe/Rome' };
    expect(reviewPlanDay(new Date('2026-01-02T22:30:00.000Z'), 'America/New_York', plan)).toEqual({ planDay: '2026-01-02', timeZone: 'Europe/Rome' });
    // Past midnight in Rome, still 2 January in New York: the same plan, not a second one for 2 January.
    expect(day('2026-01-03T01:00:00.000Z', 'America/New_York', plan)).toBe('2026-01-02');
    expect(day('2026-01-03T04:59:59.999Z', 'America/New_York', plan)).toBe('2026-01-02');
    expect(reviewPlanDay(new Date('2026-01-03T05:00:00.000Z'), 'America/New_York', plan)).toEqual({ planDay: '2026-01-03', timeZone: 'America/New_York' });
  });

  it('skips a date only between zones more than 24 hours apart, never repeats one, and leaves the plain day without a change', () => {
    // Pago Pago (UTC−11) → Kiritimati (UTC+14): when 2 January ends in Pago Pago it is already 01:00 of 4 January in Kiritimati.
    expect(day('2026-01-03T10:59:00.000Z', 'Pacific/Kiritimati', { planDay: '2026-01-02', timeZone: 'Pacific/Pago_Pago' })).toBe('2026-01-02');
    expect(day('2026-01-03T11:00:00.000Z', 'Pacific/Kiritimati', { planDay: '2026-01-02', timeZone: 'Pacific/Pago_Pago' })).toBe('2026-01-04');
    // Back the other way the plan of 4 January waits until 4 January ends in Pago Pago, 25 hours later than in Kiritimati.
    expect(day('2026-01-04T10:00:00.000Z', 'Pacific/Pago_Pago', { planDay: '2026-01-04', timeZone: 'Pacific/Kiritimati' })).toBe('2026-01-04');
    expect(day('2026-01-05T11:00:00.000Z', 'Pacific/Pago_Pago', { planDay: '2026-01-04', timeZone: 'Pacific/Kiritimati' })).toBe('2026-01-05');
    // No change: the plain calendar day; a clock set back before the plan's day gets its own date.
    expect(day('2026-01-03T00:30:00.000Z', 'Europe/Rome', { planDay: '2026-01-02', timeZone: 'Europe/Rome' })).toBe('2026-01-03');
    expect(day('2026-01-01T12:00:00.000Z', null, { planDay: '2026-01-03', timeZone: 'UTC' })).toBe('2026-01-01');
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

  it('reserves the sample for recall, not a higher-priority application of the same concept', () => {
    const candidates = [
      candidate('p', 'a', { conceptId: 'joins', needsVerification: true, level: 3, recallOnly: false, dueAt: null, lastRecallAt: null }),
      candidate('p', 'b', { conceptId: 'joins' }),
    ];
    const input = { now, timeZone: null, budgetSeconds: 60, reservedSeconds: 0, candidates };
    expect(composeReviewPlan(input).items.map((item) => item.targetId)).toEqual(['a']);
    const plan = composeReviewPlan({ ...input, reentry: { projectId: 'p', prerequisiteConceptIds: [] } });
    expect(plan.items.map((item) => item.targetId)).toEqual(['b']);
    expect(plan.need.find((item) => item.targetId === 'a')).toMatchObject({ proposed: false });
  });

  it('covers each concept before spending the spare time on other due recalls in queue order', () => {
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
    expect(plan.items.map(({ projectId, targetId }) => `${projectId}/${targetId}`)).toEqual(['p/y1', 'p/z1', 'p/a1', 'q/b0', 'p/m1', 'p/z2']);
    expect(plan.need.find((entry) => entry.targetId === 'z2')).toMatchObject({ plannable: true, proposed: true });
    expect(plan.samplesWithoutItem).toEqual([]);
  });

  it('reserves the missing first recall before adding a ready second recall of the same concept', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 180, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: ['basics'] },
      candidates: [
        candidate('p', 'z1', { ...late(3, 4), conceptId: 'basics', estimatedDurationSeconds: null }),
        candidate('p', 'z2', { ...equal, conceptId: 'basics' }),
        candidate('p', 'm1', { ...equal, conceptId: 'joins' }),
      ],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['m1', 'z2']);
    expect(plan.samplesWithoutItem).toEqual([{ projectId: 'p', targetId: 'z1', targetRevision: '1', conceptId: 'basics', level: 2, recallOnly: true }]);
  });

  it('spends the spare time on a ready further recall, never on one without an item', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 120, reservedSeconds: 0,
      reentry: { projectId: 'p', prerequisiteConceptIds: [] },
      candidates: [
        candidate('p', 'z1', { ...late(4, 4), conceptId: 'basics' }),
        candidate('p', 'z2', { ...late(3, 4), conceptId: 'basics', estimatedDurationSeconds: null }),
        candidate('p', 'z3', { ...equal, conceptId: 'basics' }),
      ],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['z1', 'z3']);
    expect(plan.samplesWithoutItem).toEqual([]);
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

  it('does not spend time reserved for earlier sessions on a second recall', () => {
    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 180, reservedSeconds: 60,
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

describe('distributeReentryReviews and the days it shapes (V09)', () => {
  const equal = late(2, 4);
  // A graded sample: its new `dueAt` is beyond any horizon here, so it takes no ordinary place.
  const graded = { dueAt: new Date(now.getTime() + 30 * DAY).toISOString(), lastRecallAt: now.toISOString() };
  const basics = ['z1', 'z2', 'z3', 'z4', 'z5'].map((id) => candidate('p', id, { ...(id === 'z1' ? graded : equal), conceptId: 'basics', estimatedDurationSeconds: 45 }));

  it('spreads the residuals of a graded concept over the horizon within each day budget; the excess stays in the queue, in order', () => {
    const distribution = distributeReentryReviews({
      now, timeZone: null, horizonDays: 1, budgetSeconds: 120, candidates: basics,
      samples: [{ projectId: 'p', targetId: 'z1', conceptId: 'basics', outcome: 'pass' }],
    });
    expect(distribution.days).toEqual([{ planDay: '2026-03-11', estimatedSeconds: 90, items: [
      { projectId: 'p', targetId: 'z2', targetRevision: '1', conceptId: 'basics', estimatedDurationSeconds: 45 },
      { projectId: 'p', targetId: 'z3', targetRevision: '1', conceptId: 'basics', estimatedDurationSeconds: 45 },
    ] }]);
    expect(distribution.deferred.map(({ targetId }) => targetId)).toEqual(['z4', 'z5']);
    expect(distribution.priorityConcepts).toEqual([]);

    const week = distributeReentryReviews({
      now, timeZone: null, horizonDays: 7, budgetSeconds: 60, candidates: basics,
      samples: [{ projectId: 'p', targetId: 'z1', conceptId: 'basics', outcome: 'pass' }],
    });
    expect(week.days.map(({ planDay, items }) => [planDay, items.map(({ targetId }) => targetId)])).toEqual([
      ['2026-03-11', ['z2']], ['2026-03-12', ['z3']], ['2026-03-13', ['z4']], ['2026-03-14', ['z5']],
      ['2026-03-15', []], ['2026-03-16', []], ['2026-03-17', []],
    ]);
    expect(week.deferred).toEqual([]);
  });

  it('distributes nothing for a sample without an outcome, never a sampled target, never a residual no ready item serves', () => {
    const distribution = distributeReentryReviews({
      now, timeZone: null, horizonDays: 2, budgetSeconds: 90, candidates: [
        ...basics.slice(0, 2),
        candidate('p', 'z3', { ...equal, conceptId: 'basics', estimatedDurationSeconds: null, itemObtainable: false }),
        candidate('p', 'z4', { ...equal, conceptId: 'basics', estimatedDurationSeconds: 45 }),
        candidate('p', 'f1', { ...graded, conceptId: 'fails', estimatedDurationSeconds: 45 }),
        candidate('p', 'f2', { ...equal, conceptId: 'fails', estimatedDurationSeconds: 45 }),
        candidate('p', 'r2', { ...equal, conceptId: 'reviewed', estimatedDurationSeconds: 45 }),
        candidate('q', 'z9', { ...equal, conceptId: 'basics', estimatedDurationSeconds: 45 }),
      ],
      samples: [
        { projectId: 'p', targetId: 'z1', conceptId: 'basics', outcome: 'pass' },
        { projectId: 'p', targetId: 'f1', conceptId: 'fails', outcome: 'fail' },
        { projectId: 'p', targetId: 'r1', conceptId: 'reviewed', outcome: null },
      ],
    });
    // z3 takes no place; f1 (its own `Again`) and r2 (no outcome yet) are not residuals; the other project's «basics» is another concept.
    // r2 and z9 are ordinary reviews due now: they fill the first day.
    expect(distribution.days.map(({ items }) => items.map(({ targetId }) => targetId))).toEqual([[], ['f2', 'z2']]);
    expect(distribution.deferred.map(({ targetId }) => targetId)).toEqual(['z4']);
    expect(distribution.priorityConcepts).toEqual([{ projectId: 'p', conceptId: 'fails' }]);
  });

  it('leaves on each day the place of the ordinary reviews due on it; a late grade within the horizon starts from its own day', () => {
    const others = [
      candidate('p', 'o1', { ...late(1, 3), conceptId: 'others', estimatedDurationSeconds: 45 }),
      candidate('p', 'o2', { dueAt: '2026-03-12T08:00:00.000Z', lastRecallAt: '2026-03-01T08:00:00.000Z', conceptId: 'others', estimatedDurationSeconds: 45 }),
      candidate('p', 'o3', { ...late(1, 3), conceptId: 'others', estimatedDurationSeconds: null, itemObtainable: false }),
      candidate('p', 'o4', { ...late(1, 3), conceptId: 'others', estimatedDurationSeconds: 45, isBeingEvaluated: true }),
    ];
    const samples = [{ projectId: 'p', targetId: 'z1', conceptId: 'basics', outcome: 'fail' as const }];
    const distribution = distributeReentryReviews({ now, timeZone: null, horizonDays: 3, budgetSeconds: 90, candidates: [...basics, ...others], samples });
    expect(distribution.days.map(({ planDay, items }) => [planDay, items.map(({ targetId }) => targetId)])).toEqual([
      ['2026-03-11', ['z2']], ['2026-03-12', ['z3']], ['2026-03-13', ['z4', 'z5']],
    ]);
    expect(distribution.deferred).toEqual([]);

    const lateGrade = distributeReentryReviews({ now, timeZone: null, horizonDays: 1, firstDay: '2026-03-10', budgetSeconds: 90, candidates: [...basics, ...others], samples });
    expect(lateGrade.days.map(({ planDay, items }) => [planDay, items.map(({ targetId }) => targetId)])).toEqual([['2026-03-10', ['z2']]]);
    expect(lateGrade.deferred.map(({ targetId }) => targetId)).toEqual(['z3', 'z4', 'z5']);
    const today = reentryDistributionOnDay(lateGrade, '2026-03-10')!;
    expect(today).toMatchObject({ withinHorizon: true, priorityConcepts: new Set(['p\u0000basics']) });
    expect([...today.held].sort()).toEqual(['p\u0000z3', 'p\u0000z4', 'p\u0000z5']);
  });

  it('holds each residual before its day and the excess through the horizon; the priority concepts come first within the horizon', () => {
    const distribution = distributeReentryReviews({
      now, timeZone: null, horizonDays: 2, budgetSeconds: 45, candidates: basics,
      samples: [{ projectId: 'p', targetId: 'z1', conceptId: 'basics', outcome: 'partial' }],
    });
    const outcomeDay = reentryDistributionOnDay(distribution, '2026-03-10')!;
    expect([...outcomeDay.held].sort()).toEqual(['p\u0000z2', 'p\u0000z3', 'p\u0000z4', 'p\u0000z5']);
    expect(outcomeDay).toMatchObject({ withinHorizon: false, priorityConcepts: new Set() });
    const dayOne = reentryDistributionOnDay(distribution, '2026-03-11')!;
    expect([...dayOne.held].sort()).toEqual(['p\u0000z3', 'p\u0000z4', 'p\u0000z5']);
    expect(dayOne).toMatchObject({ withinHorizon: true, priorityConcepts: new Set(['p\u0000basics']) });
    expect([...reentryDistributionOnDay(distribution, '2026-03-12')!.held].sort()).toEqual(['p\u0000z4', 'p\u0000z5']);
    expect(reentryDistributionOnDay(distribution, '2026-03-13')).toBeNull();

    const plan = composeReviewPlan({
      now, timeZone: null, budgetSeconds: 600, reservedSeconds: 0, priorityConcepts: dayOne.priorityConcepts,
      candidates: [candidate('p', 'a1', { ...late(5, 1), conceptId: 'indexes' }), candidate('p', 'z1', { ...equal, conceptId: 'basics' })],
    });
    expect(plan.items.map(({ targetId }) => targetId)).toEqual(['z1', 'a1']);
  });
});

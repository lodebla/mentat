import { describe, expect, it } from 'vitest';
import { calculateReturnPlan, classifyPause } from './index.js';
import type {
  CalculateReturnPlanInput,
  ReturnPlanDecision,
  ReviewPlanVersion,
  ReviewQueueCandidate,
  StudyActivityFact,
} from './index.js';

function activity(overrides: Partial<StudyActivityFact> = {}): StudyActivityFact {
  return {
    activityId: 'activity-1',
    kind: 'review_completed',
    occurredAt: '2026-11-10T11:00:00.000Z',
    targetIds: ['target-reference'],
    ...overrides,
  };
}

function candidate(
  targetId: string,
  estimatedDurationSeconds: number,
  dueAt: string,
  lastRecallAt = '2026-11-08T12:00:00.000Z',
  overrides: Partial<ReviewQueueCandidate> = {},
): ReviewQueueCandidate {
  return {
    targetId,
    estimatedDurationSeconds,
    dueAt,
    lastRecallAt,
    needsVerification: false,
    archived: false,
    hasActiveExercise: false,
    isBeingEvaluated: false,
    ...overrides,
  };
}

const now = new Date('2026-11-12T12:00:00.000Z');
const lastActivityAt = new Date(now.getTime() - 49 * 60 * 60 * 1000).toISOString();

function input(overrides: Partial<CalculateReturnPlanInput> = {}): CalculateReturnPlanInput {
  return {
    returnEventId: 'return-event-1',
    now,
    lastStudyActivity: activity({ occurredAt: lastActivityAt }),
    candidates: [],
    budgetSeconds: 600,
    ...overrides,
  };
}

describe('calculateReturnPlan', () => {
  it('treats the first access separately from return after study absence', () => {
    const result: ReturnPlanDecision = calculateReturnPlan(input({ lastStudyActivity: null }));

    expect(result).toMatchObject({
      kind: 'first_access',
      reason: 'no_previous_study',
      timeZone: 'UTC',
      event: null,
      plan: null,
    });
  });

  it('does not recognize a pause at exactly 48 hours, but does just beyond it', () => {
    const atThreshold = activity({ occurredAt: new Date(now.getTime() - 48 * 60 * 60 * 1000).toISOString() });

    expect(calculateReturnPlan(input({ lastStudyActivity: atThreshold })).kind).toBe('no_pause');
    expect(calculateReturnPlan(input()).kind).toBe('return');
  });

  it('applies a configured threshold in UTC, still exclusive at its exact value', () => {
    const at = (hours: number) => activity({ occurredAt: new Date(now.getTime() - hours * 60 * 60 * 1000).toISOString() });

    expect(calculateReturnPlan(input({ lastStudyActivity: at(49), significantPauseHours: 72 })).kind).toBe('no_pause');
    expect(calculateReturnPlan(input({ lastStudyActivity: at(72), significantPauseHours: 72 })).kind).toBe('no_pause');
    expect(calculateReturnPlan(input({ lastStudyActivity: at(72.001), significantPauseHours: 72 })).kind).toBe('return');
  });

  it('preserves the return event and reference while selecting eligible targets within budget', () => {
    const candidates = [
      candidate('needs-check', 60, '2026-11-13T12:00:00.000Z', '2026-11-10T12:00:00.000Z', {
        needsVerification: true,
      }),
      candidate('due', 60, '2026-11-11T12:00:00.000Z'),
      candidate('over-budget', 180, '2026-11-11T12:00:00.000Z'),
      candidate('active', 1, '2026-11-11T12:00:00.000Z', undefined, { hasActiveExercise: true }),
      candidate('evaluating', 1, '2026-11-11T12:00:00.000Z', undefined, { isBeingEvaluated: true }),
      candidate('future', 1, '2026-11-13T12:00:00.000Z'),
    ];
    const originalDueAt = candidates.map(({ dueAt }) => dueAt);

    const result = calculateReturnPlan(input({ candidates, budgetSeconds: 120, timeZone: 'Europe/Rome' }));

    expect(result).toMatchObject({
      kind: 'return',
      reason: 'significant_pause',
      calculatedAt: now.toISOString(),
      budgetSeconds: 120,
      timeZone: 'Europe/Rome',
      event: {
        eventId: 'return-event-1',
        occurredAt: now.toISOString(),
        referenceActivity: {
          activityId: 'activity-1',
          occurredAt: lastActivityAt,
          targetIds: ['target-reference'],
        },
      },
      plan: {
        reviewId: 'return-event-1',
        planVersion: 'return-plan-v1',
        plannedFor: now.toISOString(),
        targetIds: ['needs-check', 'due'],
        status: 'proposed',
      },
      targetReasons: [
        { targetId: 'needs-check', reason: 'needs_verification' },
        { targetId: 'due', reason: 'due' },
      ],
    });
    expect(result.selection).toEqual({
      selectedIds: ['needs-check', 'due'],
      excludedIds: ['over-budget'],
      usedSeconds: 120,
      remainingSeconds: 0,
    });
    expect(candidates.map(({ dueAt }) => dueAt)).toEqual(originalDueAt);
  });

  it('reuses an event-derived plan identity and replaces only other unstarted proposals', () => {
    const currentPlans: ReviewPlanVersion[] = [
      { reviewId: 'return-event-1', planVersion: 'return-plan-v1', plannedFor: now.toISOString(), targetIds: [], status: 'proposed' },
      { reviewId: 'old-proposal', planVersion: 'plan-v1', plannedFor: '2026-11-11T12:00:00.000Z', targetIds: ['t1'], status: 'proposed' },
      { reviewId: 'started', planVersion: 'plan-v2', plannedFor: '2026-11-10T12:00:00.000Z', targetIds: ['t2'], status: 'started' },
      { reviewId: 'completed', planVersion: 'plan-v3', plannedFor: '2026-11-09T12:00:00.000Z', targetIds: ['t3'], status: 'completed' },
    ];

    const first = calculateReturnPlan(input({ currentPlans }));
    const retry = calculateReturnPlan(input({ currentPlans }));

    expect(retry.plan).toEqual(first.plan);
    expect(retry.replacedPlanIds).toEqual(['old-proposal']);
  });
});

describe('classifyPause', () => {
  it('distinguishes the first access, a short pause and a significant one, one millisecond past the threshold', () => {
    const threshold = 48 * 60 * 60 * 1000;
    expect(classifyPause(null, now, 48)).toBe('first_access');
    expect(classifyPause(new Date(now.getTime() - threshold).toISOString(), now, 48)).toBe('no_pause');
    expect(classifyPause(new Date(now.getTime() - threshold - 1).toISOString(), now, 48)).toBe('significant_pause');
    expect(classifyPause(new Date(now.getTime() - 2 * 60 * 60 * 1000).toISOString(), now, 1)).toBe('significant_pause');
  });

  it('refuses a threshold that is not a positive number of hours', () => {
    expect(() => classifyPause(null, now, 0)).toThrow(RangeError);
    expect(() => classifyPause(null, now, Number.NaN)).toThrow(RangeError);
  });
});

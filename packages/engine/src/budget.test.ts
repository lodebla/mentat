import { describe, expect, it } from 'vitest';
import { planReviewQueue, planWithinBudget } from './index.js';

describe('planWithinBudget', () => {
  it('keeps candidate order and never exceeds the remaining seconds', () => {
    const plan = planWithinBudget(
      [
        { id: 'short', estimatedDurationSeconds: 90 },
        { id: 'long', estimatedDurationSeconds: 180 },
        { id: 'fits-last', estimatedDurationSeconds: 30 },
      ],
      120,
    );

    expect(plan).toEqual({
      selectedIds: ['short', 'fits-last'],
      excludedIds: ['long'],
      usedSeconds: 120,
      remainingSeconds: 0,
    });
  });
});

function queueCandidate(
  targetId: string,
  dueAt: string | null,
  lastRecallAt: string | null,
  needsVerification = false,
) {
  return {
    targetId,
    estimatedDurationSeconds: 30,
    dueAt,
    lastRecallAt,
    needsVerification,
    archived: false,
    hasActiveExercise: false,
    isBeingEvaluated: false,
  };
}

describe('planReviewQueue', () => {
  it('prioritizes reconfirmations, then relative lateness and target ID on ties', () => {
    const plan = planReviewQueue(
      [
        queueCandidate('z-tie', '2026-11-10T12:00:00.000Z', '2026-11-08T12:00:00.000Z'),
        queueCandidate('c-lower', '2026-11-10T12:00:00.000Z', '2026-11-03T12:00:00.000Z'),
        queueCandidate('b-relative', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
        queueCandidate('verify', null, null, true),
        queueCandidate('a-tie', '2026-11-10T12:00:00.000Z', '2026-11-08T12:00:00.000Z'),
      ],
      new Date('2026-11-12T12:00:00.000Z'),
      600,
    );

    expect(plan.selectedIds).toEqual(['verify', 'a-tie', 'b-relative', 'z-tie', 'c-lower']);
  });

  it('uses a candidate that exactly fills the budget', () => {
    const plan = planReviewQueue(
      [
        {
          ...queueCandidate('exact', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
          estimatedDurationSeconds: 100,
        },
      ],
      new Date('2026-11-12T12:00:00.000Z'),
      100,
    );

    expect(plan).toEqual({
      selectedIds: ['exact'],
      excludedIds: [],
      usedSeconds: 100,
      remainingSeconds: 0,
    });
  });

  it('ends with no selected target when every candidate exceeds the remaining budget', () => {
    const plan = planReviewQueue(
      [
        {
          ...queueCandidate('pending-b', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
          estimatedDurationSeconds: 130,
        },
        {
          ...queueCandidate('pending-a', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
          estimatedDurationSeconds: 120,
        },
      ],
      new Date('2026-11-12T12:00:00.000Z'),
      60,
    );

    expect(plan).toEqual({
      selectedIds: [],
      excludedIds: ['pending-a', 'pending-b'],
      usedSeconds: 0,
      remainingSeconds: 60,
    });
  });

  it('keeps pending targets eligible and excludes future, archived, and occupied targets', () => {
    const candidates = [
      queueCandidate('verify-without-due', null, null, true),
      {
        ...queueCandidate('due', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z'),
        lastResponseAt: '2026-11-11T12:00:00.000Z',
        elapsedSeconds: 90,
      },
      queueCandidate('z-verify-future', '2026-11-13T12:00:00.000Z', '2026-11-12T12:00:00.000Z', true),
      queueCandidate('unknown-memory', null, null),
      queueCandidate('future', '2026-11-13T12:00:00.000Z', '2026-11-12T12:00:00.000Z'),
      {
        ...queueCandidate('archived', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z', true),
        archived: true,
      },
      {
        ...queueCandidate('active', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z', true),
        hasActiveExercise: true,
      },
      {
        ...queueCandidate('evaluating', '2026-11-11T12:00:00.000Z', '2026-11-10T12:00:00.000Z', true),
        isBeingEvaluated: true,
      },
    ];

    const plan = planReviewQueue(candidates, new Date('2026-11-12T12:00:00.000Z'), 600);

    expect(plan.selectedIds).toEqual(['verify-without-due', 'z-verify-future', 'due']);
    expect(candidates[0]).toMatchObject({ dueAt: null, needsVerification: true });
    expect(candidates[1]).toMatchObject({
      dueAt: '2026-11-11T12:00:00.000Z',
      lastRecallAt: '2026-11-10T12:00:00.000Z',
      lastResponseAt: '2026-11-11T12:00:00.000Z',
      elapsedSeconds: 90,
    });
  });
});

import { describe, expect, it } from 'vitest';
import {
  calculateLearningState,
  projectEvidenceValidity,
  recalculateCurrentLearningState,
  replayLearningHistory,
} from './index.js';
import type {
  AppliedLearningRules,
  Evidence,
  EvidenceValidityEvent,
  LearningHistoryEvent,
  LearningInput,
  LearningState,
  PolicyMigration,
  ProgressParameters,
  RoadmapStructure,
  ReviewPlanVersion,
} from './index.js';

const parameters: ProgressParameters = {
  engineVersion: 'progress-engine-v1',
  policyVersion: 'policy-v1',
  progressRuleVersion: 'progress-v1',
  availabilityRuleVersion: 'availability-v1',
  recommendedTargetCount: { minimum: 3, maximum: 7 },
};

const emptyState: LearningState = {
  targetStarted: [],
  targetAttempted: [],
  targetLearned: [],
  conceptLearned: [],
  accessGranted: [],
  relaxedUnlocks: [],
  mastery: [],
  memory: [],
};

const roadmap: RoadmapStructure = {
  version: 'roadmap-v1',
  concepts: [{ id: 'c', prerequisiteIds: [] }],
  targets: [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
};

const appliedRules: AppliedLearningRules = {
  schemaVersion: 'history-v1',
  engineVersion: parameters.engineVersion,
  policyVersion: parameters.policyVersion,
  progressRuleVersion: parameters.progressRuleVersion,
  availabilityRuleVersion: parameters.availabilityRuleVersion,
};

function evidence(overrides: Partial<Evidence> & Pick<Evidence, 'id' | 'targetId'>): Evidence {
  return {
    administrationId: `administration-${overrides.id}`,
    poolItemId: `item-${overrides.id}`,
    poolItemVersion: 'pool-item-v1',
    targetRevision: 'r1',
    snapshotId: 'snapshot-v1',
    level: 2,
    administrationType: 'exercise',
    response: 'The learner response is preserved.',
    verdict: 'pass',
    answeredAt: '2026-01-01T00:00:00.000Z',
    recordedAt: '2026-01-01T00:00:01.000Z',
    sequence: 1,
    afterClarification: false,
    perceivedDifficulty: null,
    reviewerVersion: 'reviewer-v1',
    engineVersion: parameters.engineVersion,
    policyVersion: parameters.policyVersion,
    ...overrides,
  };
}

function input(
  overrides: Partial<Pick<LearningInput, 'roadmap' | 'state' | 'parameters'>> & {
    readonly evidence?: readonly Evidence[];
    readonly validityEvents?: readonly EvidenceValidityEvent[];
    readonly accessRequest?: LearningInput['facts']['accessRequest'];
  } = {},
): LearningInput {
  return {
    roadmap: overrides.roadmap ?? roadmap,
    state: overrides.state ?? emptyState,
    facts: {
      evidence: overrides.evidence ?? [],
      validityEvents: overrides.validityEvents ?? [],
      pretestOrientations: [],
      ...(overrides.accessRequest ? { accessRequest: overrides.accessRequest } : {}),
    },
    parameters: overrides.parameters ?? parameters,
    now: new Date('2026-04-01T00:00:00.000Z'),
  };
}

function eventMetadata(eventId: string, sequence: number) {
  const day = String(sequence).padStart(2, '0');
  const time = `2026-01-${day}T00:00:00.000Z`;
  return { eventId, sequence, occurredAt: time, recordedAt: time, rules: appliedRules };
}

const oldPlan: ReviewPlanVersion = {
  reviewId: 'review-old',
  planVersion: 'plan-v1',
  plannedFor: '2026-01-05T00:00:00.000Z',
  targetIds: ['t1'],
  status: 'proposed',
};

const startedPlan: ReviewPlanVersion = {
  reviewId: 'review-started',
  planVersion: 'plan-v2',
  plannedFor: '2026-01-06T00:00:00.000Z',
  targetIds: ['t1'],
  status: 'started',
};

describe('evidence validity and learning history', () => {
  it('projects late disputes and invalidations idempotently without modifying the original evidence', () => {
    const original = evidence({ id: 'e1', targetId: 't1' });
    const dispute: EvidenceValidityEvent = {
      eventId: 'contest-e1',
      evidenceId: 'e1',
      sequence: 3,
      occurredAt: '2026-01-03T00:00:00.000Z',
      type: 'contested',
      reason: 'The verdict is disputed.',
    };
    const invalidation: EvidenceValidityEvent = {
      ...dispute,
      eventId: 'invalidate-e1',
      sequence: 2,
      type: 'invalidated',
      reason: 'An evaluation defect was confirmed.',
    };

    expect(projectEvidenceValidity([original], [dispute, invalidation, dispute])).toEqual([
      { evidenceId: 'e1', validity: 'invalidated', eventId: 'invalidate-e1' },
    ]);
    expect(projectEvidenceValidity([original], [])).toEqual([
      { evidenceId: 'e1', validity: 'active', eventId: null },
    ]);
    expect(original).toMatchObject({ verdict: 'pass', response: 'The learner response is preserved.', poolItemVersion: 'pool-item-v1' });
  });

  it('replays registered facts and results only through the requested sequence, without replaying judgments', () => {
    const answered = evidence({ id: 'e1', targetId: 't1', sequence: 2 });
    const result = calculateLearningState(input({ evidence: [answered] }));
    const targetRevisionEvent: LearningHistoryEvent = {
      ...eventMetadata('revision-r1', 1),
      type: 'target_revision_recorded',
      target: roadmap.targets[0]!,
    };
    const evidenceEvent: LearningHistoryEvent = {
      ...eventMetadata('evidence-e1', 2),
      type: 'evidence_recorded',
      evidence: answered,
    };
    const concessionEvent: LearningHistoryEvent = {
      ...eventMetadata('concession-e1', 3),
      type: 'concession_recorded',
      concession: result.concessions.targetLearned[0]!,
    };
    const pretestEvent: LearningHistoryEvent = {
      ...eventMetadata('pretest-p1', 4),
      type: 'pretest_recorded',
      orientation: {
        id: 'p1',
        conceptId: 'c',
        origin: 'inferred',
        status: 'presumed_known',
        roadmapVersion: 'roadmap-v1',
        targetRevisions: [{ targetId: 't1', revision: 'r1' }],
        supportEvidenceIds: ['e1'],
        supportOrientationIds: ['source-orientation'],
        supportResponses: [{
          evidenceId: 'e1',
          targetId: 't1',
          targetRevision: 'r1',
          response: answered.response,
          verdict: answered.verdict,
          occurredAt: answered.answeredAt,
        }],
        occurredAt: '2026-01-04T00:00:00.000Z',
      },
    };
    const activityEvent: LearningHistoryEvent = {
      ...eventMetadata('activity-a1', 5),
      type: 'study_activity_recorded',
      activity: { activityId: 'a1', kind: 'exercise_answered', occurredAt: answered.answeredAt, targetIds: ['t1'] },
    };
    const patchEvent: LearningHistoryEvent = {
      ...eventMetadata('patch-v2', 6),
      type: 'roadmap_patch_recorded',
      patch: {
        patchId: 'patch-1',
        fromRoadmapVersion: 'roadmap-v1',
        toRoadmapVersion: 'roadmap-v2',
        roadmap: {
          ...roadmap,
          version: 'roadmap-v2',
          targets: [{ ...roadmap.targets[0]!, revision: 'r2' }],
        },
      },
    };
    const retirementEvent: LearningHistoryEvent = {
      ...eventMetadata('item-retired-v1', 7),
      type: 'pool_item_retired',
      retirement: {
        poolItemId: answered.poolItemId,
        poolItemVersion: answered.poolItemVersion,
        retiredAt: '2026-01-07T00:00:00.000Z',
        reason: 'The item was replaced in the active pool.',
      },
    };
    const contestEvent: LearningHistoryEvent = {
      ...eventMetadata('contest-e1', 8),
      type: 'evidence_validity_changed',
      evidenceId: 'e1',
      status: 'contested',
      reason: 'A delayed review found the verdict unsupported.',
    };
    const planEvent: LearningHistoryEvent = {
      ...eventMetadata('plan-v1', 9),
      type: 'review_plan_versioned',
      plan: oldPlan,
    };
    const memoryEvent: LearningHistoryEvent = {
      ...eventMetadata('memory-snapshot-1', 10),
      type: 'memory_snapshot_recorded',
      snapshot: {
        eventId: 'memory-snapshot-1',
        sequence: 10,
        capturedAt: '2026-01-10T00:00:00.000Z',
        targetId: 't1',
        targetRevision: 'r1',
        status: 'scheduled',
        dueAt: '2026-02-09T00:00:00.000Z',
        stability: 4.5,
        difficulty: 6.2,
        policyVersion: 'policy-v1',
        schedulerVersion: 'fsrs-v1',
        supportEvidenceIds: ['e1'],
      },
    };
    const resultEvent: LearningHistoryEvent = {
      ...eventMetadata('result-1', 11),
      type: 'learning_result_recorded',
      result,
    };
    const migration: PolicyMigration = {
      migrationId: 'migration-1',
      fromPolicyVersion: 'policy-v1',
      toPolicyVersion: 'policy-v2',
      migrationVersion: 'migration-r1',
      migratedAt: '2026-01-12T00:00:00.000Z',
    };
    const migrationEvent: LearningHistoryEvent = {
      ...eventMetadata('migration-1', 12),
      type: 'policy_migration_recorded',
      migration,
    };
    const events: LearningHistoryEvent[] = [
      targetRevisionEvent,
      evidenceEvent,
      concessionEvent,
      pretestEvent,
      activityEvent,
      patchEvent,
      retirementEvent,
      contestEvent,
      planEvent,
      memoryEvent,
      resultEvent,
      migrationEvent,
    ];

    const beforeContest = replayLearningHistory(events, 7);
    const replay = replayLearningHistory([...events].reverse(), 11);
    expect(beforeContest.poolItemRetirements).toHaveLength(1);
    expect(beforeContest.evidenceValidity).toEqual([{ evidenceId: 'e1', validity: 'active', eventId: null }]);
    expect(beforeContest.results).toEqual([]);
    expect(replay.asOfSequence).toBe(11);
    expect(replay.evidences).toEqual([answered]);
    expect(replay.evidences[0]).toMatchObject({ verdict: 'pass', response: answered.response });
    expect(replay.evidenceValidity).toEqual([{ evidenceId: 'e1', validity: 'contested', eventId: 'contest-e1' }]);
    expect(replay.targetRevisions).toHaveLength(1);
    expect(replay.concessions).toHaveLength(1);
    expect(replay.pretestOrientations).toHaveLength(1);
    expect(replay.activities).toHaveLength(1);
    expect(replay.roadmapPatches[0]?.fact.toRoadmapVersion).toBe('roadmap-v2');
    expect(replay.reviewPlanVersions[0]?.fact.planVersion).toBe('plan-v1');
    expect(replay.memorySnapshots[0]?.fact).toMatchObject({ stability: 4.5, difficulty: 6.2, policyVersion: 'policy-v1' });
    expect(replay.results).toEqual([{
      kind: 'learning',
      eventId: 'result-1',
      sequence: 11,
      rules: appliedRules,
      result,
    }]);
    expect(replay.appliedRules).toHaveLength(11);
    expect(replayLearningHistory([...events, ...events], 11)).toEqual(replay);
  });

  it('recalculates current validity in answer-time order and preserves milestones, access, and started plans', () => {
    const oldEvidence = evidence({ id: 'old-pass', targetId: 't1', answeredAt: '2026-01-01T00:00:00.000Z', sequence: 1 });
    const first = calculateLearningState(input({
      evidence: [oldEvidence],
      accessRequest: { id: 'open-c', conceptId: 'c', kind: 'recommendation' },
    }));
    const laterEvidence = evidence({
      id: 'current-pass',
      targetId: 't1',
      targetRevision: 'r2',
      answeredAt: '2026-01-02T00:00:00.000Z',
      sequence: 2,
    });
    const currentInput = input({
      roadmap: {
        ...roadmap,
        version: 'roadmap-v2',
        targets: [{ ...roadmap.targets[0]!, revision: 'r2' }],
      },
      evidence: [laterEvidence, oldEvidence],
      validityEvents: [{
        eventId: 'late-contest',
        evidenceId: oldEvidence.id,
        sequence: 3,
        occurredAt: '2026-03-01T00:00:00.000Z',
        type: 'contested',
        reason: 'A delayed review disputed the earlier result.',
      }],
      state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory },
    });
    const replacementPlan = {
      reviewId: 'review-new',
      planVersion: 'plan-v3',
      plannedFor: '2026-02-01T00:00:00.000Z',
      targetIds: ['t1'],
      status: 'proposed' as const,
    };
    const recalculated = recalculateCurrentLearningState({
      learning: currentInput,
      previousPolicyVersion: 'policy-v1',
      reviewPlans: [oldPlan, startedPlan],
      replacementPlans: [replacementPlan],
    });

    expect(recalculated.learning.projections.evidenceValidity).toEqual([
      { evidenceId: 'old-pass', validity: 'contested', eventId: 'late-contest' },
      { evidenceId: 'current-pass', validity: 'active', eventId: null },
    ]);
    expect(recalculated.learning.projections.targets[0]).toMatchObject({
      progress: 'learned',
      needsVerification: false,
      scope: { targetRevision: 'r2' },
    });
    expect(recalculated.learning.concessions.targetLearned).toEqual(first.concessions.targetLearned);
    expect(recalculated.learning.concessions.accessGranted).toEqual(first.concessions.accessGranted);
    expect(recalculated.replacedUnstartedPlanIds).toEqual(['review-old']);
    expect(recalculated.reviewPlans).toEqual([
      { ...oldPlan, status: 'superseded' },
      startedPlan,
      replacementPlan,
    ]);
    expect(recalculated.rules.policyVersion).toBe('policy-v1');
  });

  it('requires a versioned policy migration before applying changed current rules', () => {
    const changedPolicy = { ...parameters, policyVersion: 'policy-v2' };
    const learning = input({ parameters: changedPolicy });
    const migration: PolicyMigration = {
      migrationId: 'policy-migration-1',
      fromPolicyVersion: 'policy-v1',
      toPolicyVersion: 'policy-v2',
      migrationVersion: 'migration-v1',
      migratedAt: '2026-04-01T00:00:00.000Z',
    };

    expect(() => recalculateCurrentLearningState({
      learning,
      previousPolicyVersion: 'policy-v1',
      reviewPlans: [],
      replacementPlans: [],
    })).toThrow(/versioned policy migration is required/i);
    expect(recalculateCurrentLearningState({
      learning,
      previousPolicyVersion: 'policy-v1',
      policyMigration: migration,
      reviewPlans: [],
      replacementPlans: [],
    })).toMatchObject({
      previousPolicyVersion: 'policy-v1',
      policyVersion: 'policy-v2',
      policyMigration: migration,
      rules: { policyVersion: 'policy-v2' },
    });
  });

  it('selects milestone support by answeredAt and then event sequence, not result arrival order', () => {
    const laterAnswer = evidence({
      id: 'later-answer',
      targetId: 't1',
      answeredAt: '2026-01-02T00:00:00.000Z',
      sequence: 1,
    });
    const earlierAnswer = evidence({
      id: 'earlier-answer',
      targetId: 't1',
      answeredAt: '2026-01-01T00:00:00.000Z',
      sequence: 2,
    });
    const recalculated = recalculateCurrentLearningState({
      learning: input({ evidence: [laterAnswer, earlierAnswer] }),
      previousPolicyVersion: 'policy-v1',
      reviewPlans: [],
      replacementPlans: [],
    });

    expect(recalculated.learning.concessions.targetLearned[0]).toMatchObject({
      evidenceId: 'earlier-answer',
      answeredAt: '2026-01-01T00:00:00.000Z',
      support: { evidenceId: 'earlier-answer', sequence: 2 },
    });
    const sequenceTie = recalculateCurrentLearningState({
      learning: input({
        evidence: [
          evidence({ id: 'sequence-later', targetId: 't1', answeredAt: '2026-01-03T00:00:00.000Z', sequence: 4 }),
          evidence({ id: 'sequence-first', targetId: 't1', answeredAt: '2026-01-03T00:00:00.000Z', sequence: 3 }),
        ],
      }),
      previousPolicyVersion: 'policy-v1',
      reviewPlans: [],
      replacementPlans: [],
    });
    expect(sequenceTie.learning.concessions.targetLearned[0]).toMatchObject({
      evidenceId: 'sequence-first',
      support: { sequence: 3 },
    });
  });
});

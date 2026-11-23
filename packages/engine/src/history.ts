import { projectEvidenceValidity } from './evidence';
import type { Evidence, EvidenceValidityEvent, EvidenceValidityProjection } from './evidence';
import { calculateLearningState } from './progress';
import type {
  LearningConcession,
  LearningInput,
  LearningResult,
  RoadmapStructure,
  RoadmapTarget,
  PretestOrientation,
} from './progress';

export interface AppliedLearningRules {
  readonly schemaVersion: string;
  readonly engineVersion: string;
  readonly policyVersion: string;
  readonly progressRuleVersion: string;
  readonly availabilityRuleVersion: string;
}

export interface LearningHistoryEventMetadata {
  readonly eventId: string;
  readonly sequence: number;
  readonly occurredAt: string;
  readonly recordedAt: string;
  readonly rules: AppliedLearningRules;
}

export interface StudyActivityFact {
  readonly activityId: string;
  readonly kind: 'exercise_answered' | 'exercise_clarification' | 'review_completed' | 'tutor_interaction' | 'artifact_interaction';
  readonly occurredAt: string;
  readonly targetIds: readonly string[];
}

export interface PoolItemRetirementFact {
  readonly poolItemId: string;
  readonly poolItemVersion: string;
  readonly retiredAt: string;
  readonly reason: string;
}

export interface RoadmapPatchFact {
  readonly patchId: string;
  readonly fromRoadmapVersion: string;
  readonly toRoadmapVersion: string;
  readonly roadmap: RoadmapStructure;
}

export interface ReviewPlanVersion {
  readonly reviewId: string;
  readonly planVersion: string;
  readonly plannedFor: string;
  readonly targetIds: readonly string[];
  readonly status: 'proposed' | 'started' | 'completed' | 'superseded';
}

export interface ReviewPlanProposal extends Omit<ReviewPlanVersion, 'status'> {
  readonly status: 'proposed';
}

export type HistoricalMemorySnapshot =
  | {
      readonly eventId: string;
      readonly sequence: number;
      readonly capturedAt: string;
      readonly targetId: string;
      readonly targetRevision: string;
      readonly status: 'unknown';
      readonly dueAt: null;
      readonly stability: null;
      readonly difficulty: null;
      readonly policyVersion: string;
      readonly schedulerVersion: null;
      readonly supportEvidenceIds: readonly [];
    }
  | {
      readonly eventId: string;
      readonly sequence: number;
      readonly capturedAt: string;
      readonly targetId: string;
      readonly targetRevision: string;
      readonly status: 'scheduled';
      readonly dueAt: string;
      readonly stability: number;
      readonly difficulty: number;
      readonly policyVersion: string;
      readonly schedulerVersion: string;
      readonly supportEvidenceIds: readonly string[];
    };

export interface PolicyMigration {
  readonly migrationId: string;
  readonly fromPolicyVersion: string;
  readonly toPolicyVersion: string;
  readonly migrationVersion: string;
  readonly migratedAt: string;
}

export type LearningHistoryEvent =
  | (LearningHistoryEventMetadata & { readonly type: 'evidence_recorded'; readonly evidence: Evidence })
  | (LearningHistoryEventMetadata & {
      readonly type: 'evidence_validity_changed';
      readonly evidenceId: string;
      readonly status: 'contested' | 'invalidated';
      readonly reason: string;
    })
  | (LearningHistoryEventMetadata & { readonly type: 'target_revision_recorded'; readonly target: RoadmapTarget })
  | (LearningHistoryEventMetadata & { readonly type: 'pretest_recorded'; readonly orientation: PretestOrientation })
  | (LearningHistoryEventMetadata & { readonly type: 'concession_recorded'; readonly concession: LearningConcession })
  | (LearningHistoryEventMetadata & { readonly type: 'study_activity_recorded'; readonly activity: StudyActivityFact })
  | (LearningHistoryEventMetadata & { readonly type: 'pool_item_retired'; readonly retirement: PoolItemRetirementFact })
  | (LearningHistoryEventMetadata & { readonly type: 'roadmap_patch_recorded'; readonly patch: RoadmapPatchFact })
  | (LearningHistoryEventMetadata & { readonly type: 'review_plan_versioned'; readonly plan: ReviewPlanVersion })
  | (LearningHistoryEventMetadata & {
      readonly type: 'memory_snapshot_recorded';
      readonly snapshot: HistoricalMemorySnapshot;
    })
  | (LearningHistoryEventMetadata & { readonly type: 'learning_result_recorded'; readonly result: LearningResult })
  | (LearningHistoryEventMetadata & {
      readonly type: 'current_recalculation_recorded';
      readonly result: CurrentRecalculationResult;
    })
  | (LearningHistoryEventMetadata & { readonly type: 'policy_migration_recorded'; readonly migration: PolicyMigration });

export interface HistoricalFact<T> {
  readonly eventId: string;
  readonly sequence: number;
  readonly fact: T;
}

export type RecordedLearningResult =
  | {
      readonly kind: 'learning';
      readonly eventId: string;
      readonly sequence: number;
      readonly rules: AppliedLearningRules;
      readonly result: LearningResult;
    }
  | {
      readonly kind: 'current_recalculation';
      readonly eventId: string;
      readonly sequence: number;
      readonly rules: AppliedLearningRules;
      readonly result: CurrentRecalculationResult;
    };

export interface LearningHistoryReplay {
  readonly asOfSequence: number;
  readonly events: readonly LearningHistoryEvent[];
  readonly appliedRules: readonly HistoricalFact<AppliedLearningRules>[];
  readonly evidences: readonly Evidence[];
  readonly evidenceValidityEvents: readonly EvidenceValidityEvent[];
  readonly evidenceValidity: readonly EvidenceValidityProjection[];
  readonly targetRevisions: readonly HistoricalFact<RoadmapTarget>[];
  readonly concessions: readonly HistoricalFact<LearningConcession>[];
  readonly pretestOrientations: readonly HistoricalFact<PretestOrientation>[];
  readonly activities: readonly HistoricalFact<StudyActivityFact>[];
  readonly poolItemRetirements: readonly HistoricalFact<PoolItemRetirementFact>[];
  readonly roadmapPatches: readonly HistoricalFact<RoadmapPatchFact>[];
  readonly reviewPlanVersions: readonly HistoricalFact<ReviewPlanVersion>[];
  readonly memorySnapshots: readonly HistoricalFact<HistoricalMemorySnapshot>[];
  readonly policyMigrations: readonly HistoricalFact<PolicyMigration>[];
  readonly results: readonly RecordedLearningResult[];
}

export interface CurrentRecalculationInput {
  readonly learning: LearningInput;
  readonly previousPolicyVersion: string;
  readonly policyMigration?: PolicyMigration;
  readonly reviewPlans: readonly ReviewPlanVersion[];
  readonly replacementPlans: readonly ReviewPlanProposal[];
}

export interface CurrentRecalculationResult {
  readonly calculatedAt: string;
  readonly previousPolicyVersion: string;
  readonly policyVersion: string;
  readonly policyMigration: PolicyMigration | null;
  readonly rules: AppliedLearningRules;
  readonly learning: LearningResult;
  readonly reviewPlans: readonly ReviewPlanVersion[];
  readonly replacedUnstartedPlanIds: readonly string[];
}

function bySequence(left: LearningHistoryEvent, right: LearningHistoryEvent): number {
  return left.sequence - right.sequence || left.eventId.localeCompare(right.eventId);
}

function byAnsweredAt(left: Evidence, right: Evidence): number {
  return Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence || left.id.localeCompare(right.id);
}

export function replayLearningHistory(
  events: readonly LearningHistoryEvent[],
  throughSequence: number,
): LearningHistoryReplay {
  const orderedEvents = events.filter(({ sequence }) => sequence <= throughSequence).sort(bySequence);
  const seenEventIds = new Set<string>();
  const seenEvidenceIds = new Set<string>();
  const appliedEvents: LearningHistoryEvent[] = [];
  const appliedRules: HistoricalFact<AppliedLearningRules>[] = [];
  const evidences: Evidence[] = [];
  const evidenceValidityEvents: EvidenceValidityEvent[] = [];
  const targetRevisions: HistoricalFact<RoadmapTarget>[] = [];
  const concessions: HistoricalFact<LearningConcession>[] = [];
  const pretestOrientations: HistoricalFact<PretestOrientation>[] = [];
  const poolItemRetirements: HistoricalFact<PoolItemRetirementFact>[] = [];
  const activities: HistoricalFact<StudyActivityFact>[] = [];
  const roadmapPatches: HistoricalFact<RoadmapPatchFact>[] = [];
  const reviewPlanVersions: HistoricalFact<ReviewPlanVersion>[] = [];
  const memorySnapshots: HistoricalFact<HistoricalMemorySnapshot>[] = [];
  const policyMigrations: HistoricalFact<PolicyMigration>[] = [];
  const results: RecordedLearningResult[] = [];

  for (const event of orderedEvents) {
    if (seenEventIds.has(event.eventId)) continue;
    seenEventIds.add(event.eventId);
    appliedEvents.push(event);
    appliedRules.push({ eventId: event.eventId, sequence: event.sequence, fact: event.rules });

    switch (event.type) {
      case 'evidence_recorded':
        if (!seenEvidenceIds.has(event.evidence.id)) {
          seenEvidenceIds.add(event.evidence.id);
          evidences.push(event.evidence);
        }
        break;
      case 'evidence_validity_changed':
        evidenceValidityEvents.push({
          eventId: event.eventId,
          evidenceId: event.evidenceId,
          sequence: event.sequence,
          occurredAt: event.occurredAt,
          type: event.status,
          reason: event.reason,
        });
        break;
      case 'target_revision_recorded':
        targetRevisions.push({ eventId: event.eventId, sequence: event.sequence, fact: event.target });
        break;
      case 'pretest_recorded':
        pretestOrientations.push({ eventId: event.eventId, sequence: event.sequence, fact: event.orientation });
        break;
      case 'concession_recorded':
        concessions.push({ eventId: event.eventId, sequence: event.sequence, fact: event.concession });
        break;
      case 'study_activity_recorded':
        activities.push({ eventId: event.eventId, sequence: event.sequence, fact: event.activity });
        break;
      case 'pool_item_retired':
        poolItemRetirements.push({ eventId: event.eventId, sequence: event.sequence, fact: event.retirement });
        break;
      case 'roadmap_patch_recorded':
        roadmapPatches.push({ eventId: event.eventId, sequence: event.sequence, fact: event.patch });
        break;
      case 'review_plan_versioned':
        reviewPlanVersions.push({ eventId: event.eventId, sequence: event.sequence, fact: event.plan });
        break;
      case 'memory_snapshot_recorded':
        memorySnapshots.push({ eventId: event.eventId, sequence: event.sequence, fact: event.snapshot });
        break;
      case 'learning_result_recorded':
        results.push({
          kind: 'learning',
          eventId: event.eventId,
          sequence: event.sequence,
          rules: event.rules,
          result: event.result,
        });
        break;
      case 'current_recalculation_recorded':
        results.push({
          kind: 'current_recalculation',
          eventId: event.eventId,
          sequence: event.sequence,
          rules: event.rules,
          result: event.result,
        });
        break;
      case 'policy_migration_recorded':
        policyMigrations.push({ eventId: event.eventId, sequence: event.sequence, fact: event.migration });
        break;
    }
  }

  evidences.sort(byAnsweredAt);
  const evidenceValidity = projectEvidenceValidity(evidences, evidenceValidityEvents);
  return {
    asOfSequence: throughSequence,
    events: appliedEvents,
    appliedRules,
    evidences,
    evidenceValidityEvents,
    evidenceValidity,
    targetRevisions,
    concessions,
    pretestOrientations,
    activities,
    roadmapPatches,
    poolItemRetirements,
    reviewPlanVersions,
    memorySnapshots,
    policyMigrations,
    results,
  };
}

export function recalculateCurrentLearningState(input: CurrentRecalculationInput): CurrentRecalculationResult {
  const currentPolicyVersion = input.learning.parameters.policyVersion;
  const migration = input.policyMigration ?? null;
  if (input.previousPolicyVersion !== currentPolicyVersion) {
    if (
      !migration ||
      migration.fromPolicyVersion !== input.previousPolicyVersion ||
      migration.toPolicyVersion !== currentPolicyVersion
    ) {
      throw new Error('A versioned policy migration is required for a policy change.');
    }
  } else if (migration) {
    throw new Error('A policy migration must change the policy version.');
  }

  const learning = calculateLearningState(input.learning);
  const replacedUnstartedPlanIds = input.reviewPlans
    .filter(({ status }) => status === 'proposed')
    .map(({ reviewId }) => reviewId);
  const reviewPlans = [
    ...input.reviewPlans.map((plan) => plan.status === 'proposed' ? { ...plan, status: 'superseded' as const } : plan),
    ...input.replacementPlans,
  ];

  return {
    calculatedAt: learning.calculatedAt,
    previousPolicyVersion: input.previousPolicyVersion,
    policyVersion: currentPolicyVersion,
    policyMigration: migration,
    rules: {
      schemaVersion: 'learning-state-v1',
      engineVersion: input.learning.parameters.engineVersion,
      policyVersion: currentPolicyVersion,
      progressRuleVersion: input.learning.parameters.progressRuleVersion,
      availabilityRuleVersion: input.learning.parameters.availabilityRuleVersion,
    },
    learning,
    reviewPlans,
    replacedUnstartedPlanIds,
  };
}

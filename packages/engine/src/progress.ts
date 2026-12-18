import { feedsLearning, projectEvidenceValidity } from './evidence';
import type {
  Evidence,
  EvidenceValidity,
  EvidenceValidityEvent,
  EvidenceValidityProjection,
  EvidenceVerdict,
} from './evidence';

export type TargetProgress = 'unseen' | 'learning' | 'learned';
export type ConceptAvailability = 'locked' | 'available' | 'available_relaxed';
export type RelaxedUnlockReason = 'first_pass' | 'pretest' | 'learner_request';

export interface RoadmapTarget {
  readonly id: string;
  readonly conceptId: string;
  readonly revision: string;
  readonly requiredLevel: 2 | 3;
}

export interface TargetRevisionRef {
  readonly targetId: string;
  readonly revision: string;
}

export interface RoadmapConcept {
  readonly id: string;
  readonly prerequisiteIds: readonly string[];
}

export interface RoadmapStructure {
  readonly version: string;
  readonly concepts: readonly RoadmapConcept[];
  readonly targets: readonly RoadmapTarget[];
}

export interface ProgressParameters {
  readonly engineVersion: string;
  readonly policyVersion: string;
  readonly progressRuleVersion: string;
  readonly availabilityRuleVersion: string;
  readonly recommendedTargetCount: { readonly minimum: number; readonly maximum: number };
}

export type { EvidenceValidity, EvidenceValidityEvent, EvidenceValidityProjection };
export type { Evidence, EvidenceVerdict } from './evidence';

export interface TargetStartedConcession {
  readonly type: 'TargetStarted';
  readonly targetId: string;
  readonly firstEvidenceId: string;
  readonly targetRevision: string;
  readonly occurredAt: string;
  readonly ruleVersion: string;
}

export interface TargetAttemptedConcession {
  readonly type: 'TargetAttempted';
  readonly targetId: string;
  readonly firstEvidenceId: string;
  readonly targetRevision: string;
  readonly occurredAt: string;
  readonly ruleVersion: string;
}

export interface TargetLearnedConcession {
  readonly type: 'TargetLearned';
  readonly targetId: string;
  readonly evidenceId: string;
  readonly targetRevision: string;
  readonly requiredLevel: 2 | 3;
  readonly level: 1 | 2 | 3;
  readonly answeredAt: string;
  readonly grantedAt: string;
  readonly scope: {
    readonly conceptId: string;
    readonly targetId: string;
    readonly targetRevision: string;
    readonly requiredLevel: 2 | 3;
  };
  readonly support: { readonly evidenceId: string; readonly sequence: number };
  readonly ruleVersion: string;
}

export interface ConceptLearnedConcession {
  readonly type: 'ConceptLearned';
  readonly conceptId: string;
  readonly targetIds: readonly string[];
  readonly targetRevisions: readonly { readonly targetId: string; readonly revision: string }[];
  readonly grantedAt: string;
  readonly scope: { readonly roadmapVersion: string; readonly targetIds: readonly string[] };
  readonly support: { readonly targetLearnedEvidenceIds: readonly string[] };
  readonly ruleVersion: string;
}

export interface AccessGrantedConcession {
  readonly type: 'AccessGranted';
  readonly requestId: string;
  readonly conceptId: string;
  readonly mode: 'standard' | 'relaxed';
  readonly grantedAt: string;
  readonly roadmapVersion: string;
  readonly scope: {
    readonly roadmapVersion: string;
    readonly targetRevisions: readonly TargetRevisionRef[];
    readonly prerequisiteIds: readonly string[];
  };
  readonly support: {
    readonly learnedPrerequisiteIds: readonly string[];
    readonly relaxedUnlockIds: readonly string[];
  };
  readonly ruleVersion: string;
}

export interface RelaxedUnlockFact {
  readonly type: 'RelaxedUnlock';
  readonly id: string;
  readonly requestId: string;
  readonly conceptId: string;
  readonly prerequisiteId: string;
  readonly reason: RelaxedUnlockReason;
  readonly targetCount: number;
  readonly attemptedTargetCount: number;
  readonly learnedTargetCount: number;
  readonly requiredLearnedTargetCount: number;
  readonly grantedAt: string;
  readonly roadmapVersion: string;
  readonly scope: { readonly prerequisiteTargetRevisions: readonly TargetRevisionRef[] };
  readonly support: {
    readonly attemptedEvidenceIds: readonly string[];
    readonly learnedTargetEvidenceIds: readonly string[];
    readonly pretestOrientationId: string | null;
    readonly pretestEvidenceIds: readonly string[];
  };
  readonly ruleVersion: string;
}

export type MasterySnapshot =
  | { readonly targetId: string; readonly targetRevision: string; readonly status: 'unknown' }
  | {
      readonly targetId: string;
      readonly targetRevision: string;
      readonly status: 'estimated';
      readonly ratingByLevel: readonly { readonly level: 1 | 2 | 3; readonly rating: number }[];
      readonly observedAt: string;
      readonly supportEvidenceIds: readonly string[];
      readonly ruleVersion: string;
    };

export type MemorySnapshot =
  | { readonly targetId: string; readonly targetRevision: string; readonly status: 'unknown'; readonly dueAt: null }
  | {
      readonly targetId: string;
      readonly targetRevision: string;
      readonly status: 'scheduled';
      readonly dueAt: string;
      readonly lastRecallAt: string;
      readonly supportEvidenceIds: readonly string[];
      readonly schedulerVersion: string;
    };

export interface LearningConcessions {
  readonly targetStarted: readonly TargetStartedConcession[];
  readonly targetAttempted: readonly TargetAttemptedConcession[];
  readonly targetLearned: readonly TargetLearnedConcession[];
  readonly conceptLearned: readonly ConceptLearnedConcession[];
  readonly accessGranted: readonly AccessGrantedConcession[];
  readonly relaxedUnlocks: readonly RelaxedUnlockFact[];
}
export type LearningConcession =
  | TargetStartedConcession
  | TargetAttemptedConcession
  | TargetLearnedConcession
  | ConceptLearnedConcession
  | AccessGrantedConcession
  | RelaxedUnlockFact;

export interface LearningState extends LearningConcessions {
  readonly mastery: readonly MasterySnapshot[];
  readonly memory: readonly MemorySnapshot[];
}

export type PretestOrientationOrigin = 'direct' | 'inferred';

export interface PretestSupportResponse {
  readonly evidenceId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly response: string;
  readonly verdict: EvidenceVerdict;
  readonly occurredAt: string;
  /** The exercise that produced the observation, when known: the origin stays readable. */
  readonly administrationId?: string;
  /** `pretest` for the orientation run, `exercise` for a later direct check. */
  readonly source?: 'pretest' | 'exercise';
  readonly followUp?: true;
}

export interface PretestOrientation {
  readonly id: string;
  readonly conceptId: string;
  readonly origin: PretestOrientationOrigin;
  readonly status: 'verified_l2' | 'presumed_known' | 'needs_check' | 'unassessed';
  readonly roadmapVersion: string;
  readonly targetRevisions: readonly TargetRevisionRef[];
  readonly supportEvidenceIds: readonly string[];
  readonly supportOrientationIds: readonly string[];
  readonly supportResponses: readonly PretestSupportResponse[];
  /** Earlier observations of the same targets and revisions that a newer direct observation superseded: kept readable, no longer support. */
  readonly supersededResponses?: readonly PretestSupportResponse[];
  readonly occurredAt: string;
}

export interface AccessRequest {
  readonly id: string;
  readonly conceptId: string;
  readonly kind: 'recommendation' | 'learner_request';
}

export interface LearningFacts {
  readonly evidence: readonly Evidence[];
  readonly validityEvents: readonly EvidenceValidityEvent[];
  readonly pretestOrientations: readonly PretestOrientation[];
  readonly accessRequest?: AccessRequest;
}

export interface LearningInput {
  readonly roadmap: RoadmapStructure;
  readonly state: LearningState;
  readonly facts: LearningFacts;
  readonly parameters: ProgressParameters;
  readonly now: Date;
}

export interface TargetProgressProjection {
  readonly targetId: string;
  readonly progress: TargetProgress;
  readonly startedAt: string | null;
  readonly firstAttemptAt: string | null;
  readonly learnedAt: string | null;
  readonly needsVerification: boolean;
  readonly scope: {
    readonly conceptId: string;
    readonly targetRevision: string;
    readonly requiredLevel: 2 | 3;
  };
  readonly support: {
    readonly evidenceIds: readonly string[];
    readonly qualifyingEvidenceIds: readonly string[];
    readonly milestoneEvidenceId: string | null;
  };
  readonly calculatedAt: string;
  readonly rules: { readonly engineVersion: string; readonly ruleVersion: string };
}

export interface ConceptProgressProjection {
  readonly conceptId: string;
  readonly progress: TargetProgress;
  readonly learnedAt: string | null;
  readonly consolidated: boolean;
  readonly scope: {
    readonly roadmapVersion: string;
    readonly targets: readonly { readonly targetId: string; readonly revision: string; readonly requiredLevel: 2 | 3 }[];
    readonly milestoneTargetIds: readonly string[];
  };
  readonly support: {
    readonly targetLearnedEvidenceIds: readonly string[];
    readonly deferredReviewEvidenceIds: readonly string[];
  };
  readonly calculatedAt: string;
  readonly rules: { readonly engineVersion: string; readonly ruleVersion: string };
}

export interface PrerequisiteReadiness {
  readonly conceptId: string;
  readonly learned: boolean;
  readonly targetCount: number;
  readonly attemptedTargetCount: number;
  readonly learnedTargetCount: number;
  readonly requiredLearnedTargetCount: number;
  readonly knownFromPretest: boolean;
  readonly qualifies: boolean;
  readonly reason?: 'first_pass' | 'pretest';
  readonly scope: { readonly targetRevisions: readonly TargetRevisionRef[] };
  readonly support: {
    readonly attemptedEvidenceIds: readonly string[];
    readonly learnedTargetEvidenceIds: readonly string[];
    readonly pretestOrientationId: string | null;
    readonly pretestEvidenceIds: readonly string[];
  };
}

export interface ConceptAvailabilityProjection {
  readonly conceptId: string;
  readonly availability: ConceptAvailability;
  readonly recommendation: 'standard' | 'relaxed' | null;
  readonly isOpen: boolean;
  readonly structureBlocked: boolean;
  readonly gaps: readonly string[];
  readonly prerequisites: readonly PrerequisiteReadiness[];
  readonly scope: {
    readonly roadmapVersion: string;
    readonly targetRevisions: readonly TargetRevisionRef[];
  };
  readonly calculatedAt: string;
  readonly rules: { readonly engineVersion: string; readonly ruleVersion: string };
}

export interface StructureBlocker {
  readonly code: 'zero_targets';
  readonly conceptId: string;
  readonly message: 'A concept must have at least one target.';
}

export interface TargetCountWarning {
  readonly code: 'target_count_outside_recommended_range';
  readonly conceptId: string;
  readonly targetCount: number;
  readonly recommendedMinimum: number;
  readonly recommendedMaximum: number;
}

export interface AccessRequestResult {
  readonly requestId: string;
  readonly conceptId: string;
  readonly granted: boolean;
  readonly reason?: 'unknown_concept' | 'structure_blocked' | 'not_recommended';
}

export interface LearningResult {
  readonly calculatedAt: string;
  readonly roadmapVersion: string;
  readonly rules: {
    readonly engineVersion: string;
    readonly policyVersion: string;
    readonly progressRuleVersion: string;
    readonly availabilityRuleVersion: string;
  };
  readonly structure: {
    readonly blockers: readonly StructureBlocker[];
    readonly warnings: readonly TargetCountWarning[];
  };
  readonly concessions: LearningConcessions;
  readonly projections: {
    readonly evidenceValidity: readonly EvidenceValidityProjection[];
    readonly targets: readonly TargetProgressProjection[];
    readonly concepts: readonly ConceptProgressProjection[];
    readonly availability: readonly ConceptAvailabilityProjection[];
    readonly mastery: readonly MasterySnapshot[];
    readonly memory: readonly MemorySnapshot[];
  };
  readonly accessRequest?: AccessRequestResult;
}

const REAL_ATTEMPT_VERDICTS: Readonly<Record<EvidenceVerdict, boolean>> = {
  pass: true,
  partial: true,
  fail: true,
  dont_know: false,
  empty: false,
  off_topic: false,
  technical_failure: false,
};
const USABLE_PRETEST_STATUSES: Readonly<Record<PretestOrientation['status'], boolean>> = {
  verified_l2: true,
  presumed_known: true,
  needs_check: false,
  unassessed: false,
};

function byAnsweredAtThenSequence(left: Evidence, right: Evidence): number {
  return Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence || left.id.localeCompare(right.id);
}

function earliestEvidence(evidences: readonly Evidence[]): Evidence | undefined {
  let earliest: Evidence | undefined;
  for (const evidence of evidences) {
    if (!earliest || byAnsweredAtThenSequence(evidence, earliest) < 0) earliest = evidence;
  }
  return earliest;
}

function hasCurrentEvidenceSupport(
  evidenceIds: readonly string[],
  target: RoadmapTarget,
  evidenceById: ReadonlyMap<string, Evidence>,
  validityById: ReadonlyMap<string, EvidenceValidity>,
): boolean {
  return evidenceIds.length > 0 && evidenceIds.every((id) => {
    const evidence = evidenceById.get(id);
    return Boolean(
      evidence &&
      evidence.targetId === target.id &&
      evidence.targetRevision === target.revision &&
      validityById.get(id) === 'active' &&
      !evidence.afterClarification,
    );
  });
}

function pretestOrientationPriority(orientation: PretestOrientation): number {
  if (orientation.origin === 'direct' && orientation.status !== 'unassessed') return 2;
  return orientation.origin === 'inferred' && orientation.status === 'presumed_known' ? 1 : 0;
}

function hasCurrentPretestSupport(
  orientation: PretestOrientation,
  orientationsById: ReadonlyMap<string, PretestOrientation>,
  roadmapVersion: string,
  targetsByConcept: ReadonlyMap<string, readonly RoadmapTarget[]>,
  targetsById: ReadonlyMap<string, RoadmapTarget>,
  evidenceById: ReadonlyMap<string, Evidence>,
  validityById: ReadonlyMap<string, EvidenceValidity>,
  checking = new Set<string>(),
): boolean {
  if (checking.has(orientation.id)) return false;
  const currentTargets = targetsByConcept.get(orientation.conceptId) ?? [];
  if (
    orientation.roadmapVersion !== roadmapVersion ||
    currentTargets.length === 0 ||
    orientation.supportEvidenceIds.length === 0 ||
    orientation.supportEvidenceIds.length !== orientation.supportResponses.length ||
    new Set(orientation.supportEvidenceIds).size !== orientation.supportEvidenceIds.length
  ) {
    return false;
  }

  const supportResponsesById = new Map(
    orientation.supportResponses.map((response) => [response.evidenceId, response]),
  );
  if (!orientation.supportEvidenceIds.every((id) => {
    const response = supportResponsesById.get(id);
    const evidence = evidenceById.get(id);
    const target = response ? targetsById.get(response.targetId) : undefined;
    return Boolean(
      response &&
      evidence &&
      target &&
      target.revision === response.targetRevision &&
      evidence.targetId === response.targetId &&
      evidence.targetRevision === response.targetRevision &&
      evidence.response === response.response &&
      evidence.verdict === response.verdict &&
      evidence.answeredAt === response.occurredAt &&
      // The pretest observes L2; a later direct check supports from L2 up, as the classifier counts it.
      (response.source === 'exercise' ? evidence.level >= 2 : evidence.level === 2) &&
      validityById.get(id) === 'active' &&
      !evidence.afterClarification,
    );
  })) {
    return false;
  }

  if (orientation.origin === 'direct') {
    const supportedTargetRevisions = [
      ...new Map(orientation.supportResponses.map((response) => [
        response.targetId,
        { targetId: response.targetId, revision: response.targetRevision },
      ])).values(),
    ];
    return (orientation.status === 'verified_l2'
      ? orientation.supportResponses.every(({ verdict }) => verdict === 'pass')
      : orientation.status === 'needs_check' && orientation.supportResponses.some(({ verdict }) => verdict === 'fail' || verdict === 'partial')) &&
      orientation.supportOrientationIds.length === 0 &&
      sameTargetScope(orientation.targetRevisions, supportedTargetRevisions) &&
      orientation.targetRevisions.every(({ targetId, revision }) => {
        const target = targetsById.get(targetId);
        return target?.conceptId === orientation.conceptId &&
          target.revision === revision &&
          orientation.supportResponses.some((response) =>
            response.targetId === targetId &&
            response.targetRevision === revision &&
            (orientation.status !== 'verified_l2' || response.verdict === 'pass'),
          );
      });
  }
  if (
    orientation.status !== 'presumed_known' ||
    orientation.supportOrientationIds.length === 0 ||
    !sameTargetScope(
      orientation.targetRevisions,
      currentTargets.map(({ id, revision }) => ({ targetId: id, revision })),
    )
  ) {
    return false;
  }
  const checkingSupports = new Set(checking);
  checkingSupports.add(orientation.id);
  const supportingOrientations = orientation.supportOrientationIds
    .map((id) => orientationsById.get(id))
    .filter((support): support is PretestOrientation => Boolean(support));
  const supportedEvidenceIds = [...new Set(supportingOrientations.flatMap(({ supportEvidenceIds }) => supportEvidenceIds))]
    .sort((left, right) => left.localeCompare(right));
  const orientationEvidenceIds = [...orientation.supportEvidenceIds].sort((left, right) => left.localeCompare(right));
  return supportingOrientations.length === orientation.supportOrientationIds.length &&
    supportedEvidenceIds.length === orientationEvidenceIds.length &&
    supportedEvidenceIds.every((id, index) => id === orientationEvidenceIds[index]) &&
    supportingOrientations.every((support) =>
      support.origin === 'direct' &&
      support.status === 'verified_l2' &&
      support.supportOrientationIds.length === 0 &&
      hasCurrentPretestSupport(
        support,
        orientationsById,
        roadmapVersion,
        targetsByConcept,
        targetsById,
        evidenceById,
        validityById,
        checkingSupports,
      ),
    );
}

function uniqueBy<T>(values: readonly T[], key: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const id = key(value);
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function sameTargetScope(
  left: readonly { readonly targetId: string; readonly revision: string }[],
  right: readonly { readonly targetId: string; readonly revision: string }[],
): boolean {
  if (left.length !== right.length) return false;
  const orderedLeft = [...left].sort((a, b) => a.targetId.localeCompare(b.targetId));
  const orderedRight = [...right].sort((a, b) => a.targetId.localeCompare(b.targetId));
  return orderedLeft.every((target, index) =>
    target.targetId === orderedRight[index]?.targetId && target.revision === orderedRight[index]?.revision,
  );
}

export function calculateLearningState(input: LearningInput): LearningResult {
  const calculatedAt = input.now.toISOString();
  const { roadmap, state, facts, parameters } = input;
  const targetsByConcept = new Map<string, RoadmapTarget[]>();
  for (const concept of roadmap.concepts) targetsByConcept.set(concept.id, []);
  for (const target of roadmap.targets) targetsByConcept.get(target.conceptId)?.push(target);
  const evidences = uniqueBy([...facts.evidence].sort(byAnsweredAtThenSequence), ({ id }) => id);
  const evidenceValidity = projectEvidenceValidity(evidences, facts.validityEvents);
  const validityById = new Map(evidenceValidity.map(({ evidenceId, validity }) => [evidenceId, validity]));
  const evidenceById = new Map(evidences.map((evidence) => [evidence.id, evidence]));
  const targetsById = new Map(roadmap.targets.map((target) => [target.id, target]));
  // Only evidence that feeds learning grants anything: a pretest answer orients its concept (the orientation facts) and nothing else.
  const evidencesByTarget = new Map<string, Evidence[]>();
  for (const evidence of evidences.filter(feedsLearning)) {
    const targetEvidence = evidencesByTarget.get(evidence.targetId);
    if (targetEvidence) targetEvidence.push(evidence);
    else evidencesByTarget.set(evidence.targetId, [evidence]);
  }

  const blockers: StructureBlocker[] = [];
  const warnings: TargetCountWarning[] = [];
  for (const concept of roadmap.concepts) {
    const targetCount = new Set((targetsByConcept.get(concept.id) ?? []).map(({ id }) => id)).size;
    if (targetCount === 0) {
      blockers.push({
        code: 'zero_targets',
        conceptId: concept.id,
        message: 'A concept must have at least one target.',
      });
    } else if (
      targetCount < parameters.recommendedTargetCount.minimum ||
      targetCount > parameters.recommendedTargetCount.maximum
    ) {
      warnings.push({
        code: 'target_count_outside_recommended_range',
        conceptId: concept.id,
        targetCount,
        recommendedMinimum: parameters.recommendedTargetCount.minimum,
        recommendedMaximum: parameters.recommendedTargetCount.maximum,
      });
    }
  }

  const startedByTarget = new Map(state.targetStarted.map((concession) => [concession.targetId, concession]));
  const attemptedByTarget = new Map(state.targetAttempted.map((concession) => [concession.targetId, concession]));
  const learnedByTarget = new Map(state.targetLearned.map((concession) => [concession.targetId, concession]));
  const existingConceptLearned = new Map(state.conceptLearned.map((concession) => [concession.conceptId, concession]));
  const newStarted: TargetStartedConcession[] = [];
  const newAttempted: TargetAttemptedConcession[] = [];
  const newTargetLearned: TargetLearnedConcession[] = [];
  const qualifyingEvidenceByTarget = new Map<string, Evidence[]>();
  const deferredReviewEvidenceByTarget = new Map<string, Evidence[]>();
  const supportingEvidenceByTarget = new Map<string, Evidence>();
  // New access grants need an attempt that is not itself practice-only: after-clarification answers keep
  // counting for first exploration (TargetAttempted) but never support a first-pass access.
  const accessAttemptEvidenceIdByTarget = new Map<string, string>();

  for (const target of roadmap.targets) {
    const targetEvidence = evidencesByTarget.get(target.id) ?? [];
    if (!startedByTarget.has(target.id)) {
      const firstEvidence = earliestEvidence(targetEvidence);
      if (firstEvidence) {
        const concession: TargetStartedConcession = {
          type: 'TargetStarted',
          targetId: target.id,
          firstEvidenceId: firstEvidence.id,
          targetRevision: firstEvidence.targetRevision,
          occurredAt: firstEvidence.answeredAt,
          ruleVersion: parameters.progressRuleVersion,
        };
        startedByTarget.set(target.id, concession);
        newStarted.push(concession);
      }
    }

    if (!attemptedByTarget.has(target.id)) {
      const firstAttempt = earliestEvidence(targetEvidence.filter((evidence) => REAL_ATTEMPT_VERDICTS[evidence.verdict]));
      if (firstAttempt) {
        const concession: TargetAttemptedConcession = {
          type: 'TargetAttempted',
          targetId: target.id,
          firstEvidenceId: firstAttempt.id,
          targetRevision: firstAttempt.targetRevision,
          occurredAt: firstAttempt.answeredAt,
          ruleVersion: parameters.progressRuleVersion,
        };
        attemptedByTarget.set(target.id, concession);
        newAttempted.push(concession);
      }
    }

    // New accesses need an unaided, uncontested attempt; TargetAttempted stays as recorded history.
    const supportsAccess = (evidence: Evidence) => feedsLearning(evidence) && !evidence.afterClarification && validityById.get(evidence.id) === 'active';
    const recordedAttempt = attemptedByTarget.get(target.id);
    const recordedEvidence = recordedAttempt ? evidenceById.get(recordedAttempt.firstEvidenceId) : undefined;
    if (recordedAttempt && (!recordedEvidence || supportsAccess(recordedEvidence))) {
      accessAttemptEvidenceIdByTarget.set(target.id, recordedAttempt.firstEvidenceId);
    } else {
      const unaidedAttempt = earliestEvidence(
        targetEvidence.filter((evidence) => REAL_ATTEMPT_VERDICTS[evidence.verdict] && supportsAccess(evidence)),
      );
      if (unaidedAttempt) accessAttemptEvidenceIdByTarget.set(target.id, unaidedAttempt.id);
    }

    const qualifyingEvidence = targetEvidence.filter(
      (evidence) =>
        evidence.verdict === 'pass' &&
        validityById.get(evidence.id) === 'active' &&
        !evidence.afterClarification &&
        evidence.targetRevision === target.revision &&
        evidence.level >= target.requiredLevel,
    );
    const deferredReviewEvidence = targetEvidence.filter(
      (evidence) =>
        evidence.administrationType === 'deferred_review' &&
        evidence.verdict === 'pass' &&
        validityById.get(evidence.id) === 'active' &&
        !evidence.afterClarification &&
        evidence.targetRevision === target.revision,
    );
    qualifyingEvidenceByTarget.set(target.id, qualifyingEvidence);
    deferredReviewEvidenceByTarget.set(target.id, deferredReviewEvidence);
    const supportingPass = earliestEvidence(qualifyingEvidence);
    if (supportingPass) supportingEvidenceByTarget.set(target.id, supportingPass);
    if (!learnedByTarget.has(target.id) && supportingPass) {
      const concession: TargetLearnedConcession = {
        type: 'TargetLearned',
        targetId: target.id,
        evidenceId: supportingPass.id,
        targetRevision: target.revision,
        requiredLevel: target.requiredLevel,
        level: supportingPass.level,
        answeredAt: supportingPass.answeredAt,
        grantedAt: calculatedAt,
        scope: {
          conceptId: target.conceptId,
          targetId: target.id,
          targetRevision: target.revision,
          requiredLevel: target.requiredLevel,
        },
        support: { evidenceId: supportingPass.id, sequence: supportingPass.sequence },
        ruleVersion: parameters.progressRuleVersion,
      };
      learnedByTarget.set(target.id, concession);
      newTargetLearned.push(concession);
    }
  }

  const targetProjections: TargetProgressProjection[] = roadmap.targets.map((target) => {
    const targetEvidence = evidencesByTarget.get(target.id) ?? [];
    const started = startedByTarget.get(target.id);
    const attempted = attemptedByTarget.get(target.id);
    const learned = learnedByTarget.get(target.id);
    const qualifyingEvidence = qualifyingEvidenceByTarget.get(target.id) ?? [];
    const currentSupport = supportingEvidenceByTarget.get(target.id);
    const changedSincePriorActivity =
      (started !== undefined && started.targetRevision !== target.revision) ||
      (attempted !== undefined && attempted.targetRevision !== target.revision);
    return {
      targetId: target.id,
      progress: learned ? 'learned' : started || attempted ? 'learning' : 'unseen',
      startedAt: started?.occurredAt ?? attempted?.occurredAt ?? null,
      firstAttemptAt: attempted?.occurredAt ?? null,
      learnedAt: learned?.grantedAt ?? null,
      needsVerification: Boolean(!currentSupport && (learned || changedSincePriorActivity)),
      scope: {
        conceptId: target.conceptId,
        targetRevision: target.revision,
        requiredLevel: target.requiredLevel,
      },
      support: {
        evidenceIds: targetEvidence.map(({ id }) => id),
        qualifyingEvidenceIds: qualifyingEvidence.map(({ id }) => id),
        milestoneEvidenceId: learned?.evidenceId ?? null,
      },
      calculatedAt,
      rules: { engineVersion: parameters.engineVersion, ruleVersion: parameters.progressRuleVersion },
    };
  });

  const targetProjectionById = new Map(targetProjections.map((projection) => [projection.targetId, projection]));
  const newConceptLearned: ConceptLearnedConcession[] = [];

  for (const concept of roadmap.concepts) {
    const conceptTargets = uniqueBy(targetsByConcept.get(concept.id) ?? [], ({ id }) => id);
    if (existingConceptLearned.has(concept.id) || conceptTargets.length === 0) continue;
    if (conceptTargets.every((target) => targetProjectionById.get(target.id)?.progress === 'learned')) {
      const targetLearned = conceptTargets.map((target) => learnedByTarget.get(target.id)).filter(
        (concession): concession is TargetLearnedConcession => Boolean(concession),
      );
      const concession: ConceptLearnedConcession = {
        type: 'ConceptLearned',
        conceptId: concept.id,
        targetIds: conceptTargets.map(({ id }) => id),
        targetRevisions: conceptTargets.map(({ id, revision }) => ({ targetId: id, revision })),
        grantedAt: calculatedAt,
        scope: { roadmapVersion: roadmap.version, targetIds: conceptTargets.map(({ id }) => id) },
        support: { targetLearnedEvidenceIds: targetLearned.map(({ evidenceId }) => evidenceId) },
        ruleVersion: parameters.progressRuleVersion,
      };
      existingConceptLearned.set(concept.id, concession);
      newConceptLearned.push(concession);
    }
  }

  const attemptedTargetIds = new Set(accessAttemptEvidenceIdByTarget.keys());
  const learnedTargetIds = new Set([...learnedByTarget.keys()]);
  const pretestOrientationsById = new Map(facts.pretestOrientations.map((orientation) => [orientation.id, orientation]));
  const pretestByConcept = new Map<string, PretestOrientation>();
  for (const orientation of facts.pretestOrientations) {
    const previous = pretestByConcept.get(orientation.conceptId);
    const orientationAt = Date.parse(orientation.occurredAt);
    const previousAt = previous ? Date.parse(previous.occurredAt) : Number.NEGATIVE_INFINITY;
    if (
      orientationAt > previousAt ||
      (orientationAt === previousAt &&
        previous &&
        (pretestOrientationPriority(orientation) > pretestOrientationPriority(previous) ||
          (pretestOrientationPriority(orientation) === pretestOrientationPriority(previous) &&
            orientation.id.localeCompare(previous.id) > 0)))
    ) {
      pretestByConcept.set(orientation.conceptId, orientation);
    }
  }
  const knownFromPretest = (conceptId: string): boolean => {
    const orientation = pretestByConcept.get(conceptId);
    if (!orientation || !USABLE_PRETEST_STATUSES[orientation.status]) return false;
    if (orientation.origin === 'inferred') {
      const direct = facts.pretestOrientations
        .filter((candidate) => candidate.conceptId === conceptId && candidate.origin === 'direct' &&
          hasCurrentPretestSupport(candidate, pretestOrientationsById, roadmap.version, targetsByConcept, targetsById, evidenceById, validityById))
        .sort((a, b) => Date.parse(b.occurredAt) - Date.parse(a.occurredAt) || b.id.localeCompare(a.id))[0];
      if (direct?.status === 'needs_check') return false;
    }
    return hasCurrentPretestSupport(
      orientation,
      pretestOrientationsById,
      roadmap.version,
      targetsByConcept,
      targetsById,
      evidenceById,
      validityById,
    );
  };

  const readinessByConcept = new Map<string, Omit<ConceptAvailabilityProjection, 'availability' | 'isOpen'>>();
  for (const concept of roadmap.concepts) {
    const conceptTargets = uniqueBy(targetsByConcept.get(concept.id) ?? [], ({ id }) => id);
    const prerequisiteReadiness: PrerequisiteReadiness[] = concept.prerequisiteIds.map((prerequisiteId) => {
      const prerequisiteTargets = uniqueBy(targetsByConcept.get(prerequisiteId) ?? [], ({ id }) => id);
      const targetIds = new Set(prerequisiteTargets.map(({ id }) => id));
      const attemptedTargetCount = [...targetIds].filter((targetId) => attemptedTargetIds.has(targetId)).length;
      const learnedTargetCount = [...targetIds].filter((targetId) => learnedTargetIds.has(targetId)).length;
      const learned = prerequisiteTargets.length > 0 && existingConceptLearned.has(prerequisiteId);
      const known = knownFromPretest(prerequisiteId);
      const requiredLearnedTargetCount = Math.ceil(prerequisiteTargets.length / 2);
      const firstPassReady =
        prerequisiteTargets.length > 0 &&
        attemptedTargetCount === prerequisiteTargets.length &&
        learnedTargetCount >= requiredLearnedTargetCount;
      const qualifies = learned || known || firstPassReady;
      const pretestOrientation = known ? pretestByConcept.get(prerequisiteId) : undefined;
      const attemptedEvidenceIds = prerequisiteTargets
        .map(({ id }) => accessAttemptEvidenceIdByTarget.get(id))
        .filter((id): id is string => Boolean(id));
      const learnedTargetEvidenceIds = prerequisiteTargets
        .map(({ id }) => learnedByTarget.get(id)?.evidenceId)
        .filter((id): id is string => Boolean(id));
      return {
        conceptId: prerequisiteId,
        learned,
        targetCount: prerequisiteTargets.length,
        attemptedTargetCount,
        learnedTargetCount,
        requiredLearnedTargetCount,
        knownFromPretest: known,
        qualifies,
        ...(!learned && qualifies ? { reason: known ? 'pretest' as const : 'first_pass' as const } : {}),
        scope: {
          targetRevisions: prerequisiteTargets.map(({ id, revision }) => ({ targetId: id, revision })),
        },
        support: {
          attemptedEvidenceIds,
          learnedTargetEvidenceIds,
          pretestOrientationId: pretestOrientation?.id ?? null,
          pretestEvidenceIds: pretestOrientation?.supportEvidenceIds ?? [],
        },
      };
    });
    const hasStandardReadiness = prerequisiteReadiness.every(({ learned }) => learned);
    const hasRelaxedReadiness = prerequisiteReadiness.every(({ qualifies }) => qualifies);
    readinessByConcept.set(concept.id, {
      conceptId: concept.id,
      recommendation: hasStandardReadiness ? 'standard' : hasRelaxedReadiness ? 'relaxed' : null,
      structureBlocked: (targetsByConcept.get(concept.id) ?? []).length === 0,
      gaps: prerequisiteReadiness.filter(({ learned }) => !learned).map(({ conceptId }) => conceptId),
      prerequisites: prerequisiteReadiness,
      scope: {
        roadmapVersion: roadmap.version,
        targetRevisions: conceptTargets.map(({ id, revision }) => ({ targetId: id, revision })),
      },
      calculatedAt,
      rules: { engineVersion: parameters.engineVersion, ruleVersion: parameters.availabilityRuleVersion },
    });
  }

  const newAccessGranted: AccessGrantedConcession[] = [];
  const newRelaxedUnlocks: RelaxedUnlockFact[] = [];
  let accessRequest: AccessRequestResult | undefined;
  if (facts.accessRequest) {
    const request = facts.accessRequest;
    const readiness = readinessByConcept.get(request.conceptId);
    if (!readiness) {
      accessRequest = { requestId: request.id, conceptId: request.conceptId, granted: false, reason: 'unknown_concept' };
    } else if (readiness.structureBlocked) {
      accessRequest = { requestId: request.id, conceptId: request.conceptId, granted: false, reason: 'structure_blocked' };
    } else if (request.kind === 'recommendation' && readiness.recommendation === null) {
      accessRequest = { requestId: request.id, conceptId: request.conceptId, granted: false, reason: 'not_recommended' };
    } else {
      const existingRequest = state.accessGranted.some(({ requestId }) => requestId === request.id);
      if (!existingRequest) {
        const mode = readiness.recommendation === 'standard' ? 'standard' : 'relaxed';
        const missingPrerequisites = readiness.prerequisites.filter(({ learned }) => !learned);
        const relaxedUnlockIds =
          mode === 'relaxed'
            ? missingPrerequisites.map(({ conceptId }) => `${request.id}:${conceptId}`)
            : [];

        if (mode === 'relaxed') {
          for (const prerequisite of missingPrerequisites) {
            const reason: RelaxedUnlockReason =
              request.kind === 'learner_request' ? 'learner_request' : prerequisite.reason ?? 'first_pass';
            const id = `${request.id}:${prerequisite.conceptId}`;
            const alreadyRecorded = state.relaxedUnlocks.some((unlock) => unlock.id === id);
            if (!alreadyRecorded) {
              newRelaxedUnlocks.push({
                type: 'RelaxedUnlock',
                id,
                requestId: request.id,
                conceptId: request.conceptId,
                prerequisiteId: prerequisite.conceptId,
                reason,
                targetCount: prerequisite.targetCount,
                attemptedTargetCount: prerequisite.attemptedTargetCount,
                learnedTargetCount: prerequisite.learnedTargetCount,
                requiredLearnedTargetCount: prerequisite.requiredLearnedTargetCount,
                grantedAt: calculatedAt,
                roadmapVersion: roadmap.version,
                scope: { prerequisiteTargetRevisions: prerequisite.scope.targetRevisions },
                support: {
                  attemptedEvidenceIds: prerequisite.support.attemptedEvidenceIds,
                  learnedTargetEvidenceIds: prerequisite.support.learnedTargetEvidenceIds,
                  pretestOrientationId:
                    reason === 'pretest' ? prerequisite.support.pretestOrientationId : null,
                  pretestEvidenceIds:
                    reason === 'pretest' ? prerequisite.support.pretestEvidenceIds : [],
                },
                ruleVersion: parameters.availabilityRuleVersion,
              });
            }
          }
        }

        newAccessGranted.push({
          type: 'AccessGranted',
          requestId: request.id,
          conceptId: request.conceptId,
          mode,
          grantedAt: calculatedAt,
          roadmapVersion: roadmap.version,
          scope: {
            roadmapVersion: roadmap.version,
            targetRevisions: readiness.scope.targetRevisions,
            prerequisiteIds: readiness.prerequisites.map(({ conceptId }) => conceptId),
          },
          support: {
            learnedPrerequisiteIds: readiness.prerequisites
              .filter(({ learned }) => learned)
              .map(({ conceptId }) => conceptId),
            relaxedUnlockIds,
          },
          ruleVersion: parameters.availabilityRuleVersion,
        });
      }
      accessRequest = { requestId: request.id, conceptId: request.conceptId, granted: true };
    }
  }

  const allTargetStarted = uniqueBy([...state.targetStarted, ...newStarted], ({ targetId }) => targetId);
  const allTargetAttempted = uniqueBy([...state.targetAttempted, ...newAttempted], ({ targetId }) => targetId);
  const allTargetLearned = uniqueBy([...state.targetLearned, ...newTargetLearned], ({ targetId }) => targetId);
  const allConceptLearned = uniqueBy([...state.conceptLearned, ...newConceptLearned], ({ conceptId }) => conceptId);
  const allAccessGranted = uniqueBy([...state.accessGranted, ...newAccessGranted], ({ requestId }) => requestId);
  const allRelaxedUnlocks = uniqueBy([...state.relaxedUnlocks, ...newRelaxedUnlocks], ({ id }) => id);
  const accessConceptIds = new Set(allAccessGranted.map(({ conceptId }) => conceptId));
  const acceptedRequest = accessRequest?.granted ? accessRequest.conceptId : null;

  const availability: ConceptAvailabilityProjection[] = roadmap.concepts.map((concept) => {
    const readiness = readinessByConcept.get(concept.id)!;
    const allPrerequisitesLearned = readiness.prerequisites.every(({ learned }) => learned);
    const isOpen = accessConceptIds.has(concept.id) || acceptedRequest === concept.id;
    const availabilityState: ConceptAvailability = readiness.structureBlocked
      ? 'locked'
      : allPrerequisitesLearned
        ? 'available'
        : readiness.recommendation === 'relaxed' || isOpen
          ? 'available_relaxed'
          : 'locked';
    return {
      ...readiness,
      availability: availabilityState,
      isOpen,
    };
  });

  const conceptProjections: ConceptProgressProjection[] = roadmap.concepts.map((concept) => {
    const conceptTargets = uniqueBy(targetsByConcept.get(concept.id) ?? [], ({ id }) => id);
    const learned = conceptTargets.length === 0 ? undefined : existingConceptLearned.get(concept.id);
    const targetProjectionsForConcept = conceptTargets.map(({ id }) => targetProjectionById.get(id)!);
    const derivedProgress: TargetProgress =
      targetProjectionsForConcept.some(({ progress }) => progress !== 'unseen') ? 'learning' : 'unseen';
    const deferredReviewEvidenceIds = conceptTargets.flatMap(
      ({ id }) => (deferredReviewEvidenceByTarget.get(id) ?? []).map(({ id: evidenceId }) => evidenceId),
    );
    const everyCurrentTargetReviewed =
      conceptTargets.length > 0 &&
      conceptTargets.every((target) => (deferredReviewEvidenceByTarget.get(target.id)?.length ?? 0) > 0);
    return {
      conceptId: concept.id,
      progress: learned ? 'learned' : derivedProgress,
      learnedAt: learned?.grantedAt ?? null,
      consolidated: Boolean(learned && everyCurrentTargetReviewed),
      scope: {
        roadmapVersion: roadmap.version,
        targets: conceptTargets.map(({ id, revision, requiredLevel }) => ({ targetId: id, revision, requiredLevel })),
        milestoneTargetIds: learned?.targetIds ?? [],
      },
      support: {
        targetLearnedEvidenceIds: learned?.support.targetLearnedEvidenceIds ?? [],
        deferredReviewEvidenceIds,
      },
      calculatedAt,
      rules: { engineVersion: parameters.engineVersion, ruleVersion: parameters.progressRuleVersion },
    };
  });

  const masteryByTarget = new Map(state.mastery.map((snapshot) => [`${snapshot.targetId}:${snapshot.targetRevision}`, snapshot]));
  const memoryByTarget = new Map(state.memory.map((snapshot) => [`${snapshot.targetId}:${snapshot.targetRevision}`, snapshot]));
  const mastery: MasterySnapshot[] = roadmap.targets.map((target) => {
    const snapshot = masteryByTarget.get(`${target.id}:${target.revision}`);
    return snapshot?.status === 'estimated' &&
      hasCurrentEvidenceSupport(snapshot.supportEvidenceIds, target, evidenceById, validityById)
      ? snapshot
      : snapshot?.status === 'unknown'
        ? snapshot
        : { targetId: target.id, targetRevision: target.revision, status: 'unknown' };
  });
  const memory: MemorySnapshot[] = roadmap.targets.map((target) => {
    const snapshot = memoryByTarget.get(`${target.id}:${target.revision}`);
    return snapshot?.status === 'scheduled' &&
      hasCurrentEvidenceSupport(snapshot.supportEvidenceIds, target, evidenceById, validityById)
      ? snapshot
      : snapshot?.status === 'unknown'
        ? snapshot
        : { targetId: target.id, targetRevision: target.revision, status: 'unknown', dueAt: null };
  });


  return {
    calculatedAt,
    roadmapVersion: roadmap.version,
    rules: {
      engineVersion: parameters.engineVersion,
      policyVersion: parameters.policyVersion,
      progressRuleVersion: parameters.progressRuleVersion,
      availabilityRuleVersion: parameters.availabilityRuleVersion,
    },
    structure: { blockers, warnings },
    concessions: {
      targetStarted: allTargetStarted,
      targetAttempted: allTargetAttempted,
      targetLearned: allTargetLearned,
      conceptLearned: allConceptLearned,
      accessGranted: allAccessGranted,
      relaxedUnlocks: allRelaxedUnlocks,
    },
    projections: {
      evidenceValidity,
      targets: targetProjections,
      concepts: conceptProjections,
      availability,
      mastery,
      memory,
    },
    ...(accessRequest ? { accessRequest } : {}),
  };
}

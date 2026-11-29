import type { EvidenceValidity, EvidenceVerdict } from './evidence.js';
import type {
  PretestOrientation,
  PretestOrientationOrigin,
  PretestSupportResponse,
  RoadmapStructure,
  RoadmapTarget,
  TargetRevisionRef,
} from './progress.js';

export interface PretestResponseObservation {
  readonly evidenceId: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly verdict: EvidenceVerdict;
  readonly response: string;
  readonly observedAt: string;
  readonly validity: EvidenceValidity;
  readonly afterClarification: boolean;
  readonly administrationId?: string;
  /** Order of the evaluation fact, when known: it breaks ties between observations made at the same instant. */
  readonly sequence?: number;
  /** `exercise` marks a direct check after the pretest: the newest observation of a target and revision prevails. */
  readonly source?: 'pretest' | 'exercise';
}

export interface ClassifyPretestInput {
  readonly roadmap: RoadmapStructure;
  readonly runId: string;
  readonly queriedConceptIds: readonly string[];
  readonly responses: readonly PretestResponseObservation[];
  readonly now: Date;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function transitiveAncestorsByConcept(
  roadmap: RoadmapStructure,
  conceptsById: ReadonlyMap<string, RoadmapStructure['concepts'][number]>,
): Map<string, Set<string>> {
  const ancestorsByConcept = new Map<string, Set<string>>();
  for (const concept of roadmap.concepts) {
    const ancestors = new Set<string>();
    const pending = [...concept.prerequisiteIds];
    while (pending.length > 0) {
      const prerequisiteId = pending.pop()!;
      if (ancestors.has(prerequisiteId)) continue;
      ancestors.add(prerequisiteId);
      const prerequisite = conceptsById.get(prerequisiteId);
      if (prerequisite) pending.push(...prerequisite.prerequisiteIds);
    }
    ancestorsByConcept.set(concept.id, ancestors);
  }
  return ancestorsByConcept;
}

function pretestOrientationId(input: {
  readonly runId: string;
  readonly roadmapVersion: string;
  readonly origin: PretestOrientationOrigin;
  readonly conceptId: string;
  readonly status: PretestOrientation['status'];
  readonly targetRevisions: readonly TargetRevisionRef[];
  readonly supportOrientationIds: readonly string[];
  readonly supportEvidenceIds: readonly string[];
}): string {
  return JSON.stringify([
    input.runId,
    input.roadmapVersion,
    input.origin,
    input.conceptId,
    input.status,
    input.targetRevisions,
    input.supportOrientationIds,
    input.supportEvidenceIds,
  ]);
}

export function classifyPretest(input: ClassifyPretestInput): PretestOrientation[] {
  const occurredAt = input.now.toISOString();
  const conceptById = new Map(input.roadmap.concepts.map((concept) => [concept.id, concept]));
  const ancestorsByConcept = transitiveAncestorsByConcept(input.roadmap, conceptById);
  const targetsById = new Map(input.roadmap.targets.map((target) => [target.id, target]));
  const targetsByConcept = new Map<string, RoadmapTarget[]>();
  for (const target of input.roadmap.targets) {
    const targets = targetsByConcept.get(target.conceptId) ?? [];
    targets.push(target);
    targetsByConcept.set(target.conceptId, targets);
  }

  const directlyObservedConceptIds = new Set(input.queriedConceptIds);
  const responsesByConcept = new Map<string, PretestResponseObservation[]>();
  const seenEvidenceIds = new Set<string>();
  for (const response of input.responses) {
    if (seenEvidenceIds.has(response.evidenceId)) continue;
    seenEvidenceIds.add(response.evidenceId);
    const target = targetsById.get(response.targetId);
    // The pretest observes L2; a later check counts from L2 up (an L3 answer also shows the L2 ability).
    const levelObserved = response.source === 'exercise' ? response.level >= 2 : response.level === 2;
    if (!target || target.revision !== response.targetRevision || !levelObserved) continue;
    directlyObservedConceptIds.add(target.conceptId);
    if (response.validity !== 'active' || response.afterClarification) continue;
    const responses = responsesByConcept.get(target.conceptId) ?? [];
    responses.push(response);
    responsesByConcept.set(target.conceptId, responses);
  }

  const orientations: PretestOrientation[] = [];
  for (const conceptId of [...directlyObservedConceptIds].sort(compareText)) {
    if (!conceptById.has(conceptId)) continue;
    const hasTargets = (targetsByConcept.get(conceptId)?.length ?? 0) > 0;
    const responses = responsesByConcept.get(conceptId) ?? [];
    responses.sort((left, right) => compareText(left.observedAt, right.observedAt) || (left.sequence ?? 0) - (right.sequence ?? 0) || compareText(left.evidenceId, right.evidenceId));
    const observedTargetIds = [...new Set(responses.map(({ targetId }) => targetId))].sort(compareText);
    // Within the pretest every answer on a target counts; once a later check observed the same target and revision,
    // the newest observation prevails and the earlier ones stay readable as superseded support.
    const deciding = responses.filter((response) => {
      const sameTarget = responses.filter(({ targetId }) => targetId === response.targetId);
      return sameTarget.some(({ source }) => source === 'exercise') ? sameTarget.at(-1) === response : true;
    });
    const hasDifficulty = deciding.some(({ verdict }) => verdict === 'partial' || verdict === 'fail');
    const allObservedTargetsPassed =
      hasTargets &&
      observedTargetIds.length > 0 &&
      observedTargetIds.every((targetId) =>
        deciding.some((response) => response.targetId === targetId && response.verdict === 'pass'),
      );
    const status: PretestOrientation['status'] = hasDifficulty
      ? 'needs_check'
      : allObservedTargetsPassed
        ? 'verified_l2'
        : 'unassessed';
    const supportingResponses = status === 'verified_l2'
      ? deciding.filter(({ verdict }) => verdict === 'pass')
      : deciding;
    const superseded = responses.filter((response) => !deciding.includes(response));
    const targetRevisions: TargetRevisionRef[] = [
      ...new Map(supportingResponses.map(({ targetId, targetRevision }) => [
        targetId,
        { targetId, revision: targetRevision },
      ])).values(),
    ].sort((left, right) => compareText(left.targetId, right.targetId));
    const describe = (response: PretestResponseObservation): PretestSupportResponse => ({
      evidenceId: response.evidenceId,
      targetId: response.targetId,
      targetRevision: response.targetRevision,
      response: response.response,
      verdict: response.verdict,
      occurredAt: response.observedAt,
      ...(response.administrationId ? { administrationId: response.administrationId } : {}),
      ...(response.source ? { source: response.source } : {}),
    });
    const supportEvidenceIds = supportingResponses.map(({ evidenceId }) => evidenceId);
    const supportResponses = supportingResponses.map(describe);
    const supportOrientationIds: string[] = [];
    const orientationIdInput = {
      runId: input.runId,
      roadmapVersion: input.roadmap.version,
      origin: 'direct' as const,
      conceptId,
      status,
      targetRevisions,
      supportOrientationIds,
      supportEvidenceIds,
    };
    orientations.push({
      id: pretestOrientationId(orientationIdInput),
      conceptId,
      origin: 'direct',
      status,
      roadmapVersion: input.roadmap.version,
      targetRevisions,
      supportEvidenceIds,
      supportOrientationIds,
      supportResponses,
      ...(superseded.length > 0 ? { supersededResponses: superseded.map(describe) } : {}),
      occurredAt,
    });
  }

  const directOrientationByConcept = new Map(orientations.map((orientation) => [orientation.conceptId, orientation]));

  const supportingOrientationsByAncestor = new Map<string, PretestOrientation[]>();
  for (const orientation of orientations) {
    if (orientation.status !== 'verified_l2') continue;
    for (const ancestorId of ancestorsByConcept.get(orientation.conceptId) ?? []) {
      const direct = directOrientationByConcept.get(ancestorId);
      if (direct?.status === 'needs_check' || direct?.status === 'verified_l2') continue;
      if ((targetsByConcept.get(ancestorId) ?? []).length === 0) continue;
      const supporting = supportingOrientationsByAncestor.get(ancestorId) ?? [];
      supporting.push(orientation);
      supportingOrientationsByAncestor.set(ancestorId, supporting);
    }
  }

  const inferredOrientations: PretestOrientation[] = [];
  for (const [conceptId, supportingOrientations] of supportingOrientationsByAncestor) {
    const targetRevisions = (targetsByConcept.get(conceptId) ?? [])
      .slice()
      .sort((left, right) => compareText(left.id, right.id))
      .map(({ id, revision }) => ({ targetId: id, revision }));
    const supporting = supportingOrientations.slice().sort((left, right) =>
      compareText(left.conceptId, right.conceptId) || compareText(left.id, right.id),
    );
    const supportOrientationIds = supporting.map(({ id }) => id);
    const supportEvidenceIds = [...new Set(supporting.flatMap(({ supportEvidenceIds: ids }) => ids))].sort(compareText);
    const supportResponsesById = new Map<string, PretestSupportResponse>();
    for (const orientation of supporting) {
      for (const response of orientation.supportResponses) {
        supportResponsesById.set(response.evidenceId, response);
      }
    }
    const supportResponses = [...supportResponsesById.values()].sort((left, right) =>
      compareText(left.occurredAt, right.occurredAt) || compareText(left.evidenceId, right.evidenceId),
    );
    const status = 'presumed_known' as const;
    const id = pretestOrientationId({
      runId: input.runId,
      roadmapVersion: input.roadmap.version,
      origin: 'inferred',
      conceptId,
      status,
      targetRevisions,
      supportOrientationIds,
      supportEvidenceIds,
    });
    inferredOrientations.push({
      id,
      conceptId,
      origin: 'inferred',
      status,
      roadmapVersion: input.roadmap.version,
      targetRevisions,
      supportEvidenceIds,
      supportOrientationIds,
      supportResponses,
      occurredAt,
    });
  }

  orientations.push(...inferredOrientations);
  orientations.sort((left, right) =>
    compareText(left.conceptId, right.conceptId) || compareText(left.origin, right.origin),
  );
  return orientations;
}

export function selectPretestConcept(
  roadmap: RoadmapStructure,
  orientedConceptIds: readonly string[],
): string | null {
  const conceptsById = new Map(roadmap.concepts.map((concept) => [concept.id, concept]));
  const oriented = new Set(orientedConceptIds);
  const ancestorsByConcept = transitiveAncestorsByConcept(roadmap, conceptsById);

  const unorientedDescendantCounts = new Map(roadmap.concepts.map(({ id }) => [id, 0]));
  for (const concept of roadmap.concepts) {
    if (oriented.has(concept.id)) continue;
    for (const ancestorId of ancestorsByConcept.get(concept.id) ?? []) {
      unorientedDescendantCounts.set(ancestorId, (unorientedDescendantCounts.get(ancestorId) ?? 0) + 1);
    }
  }

  let selectedId: string | null = null;
  let selectedScore = -1;
  for (const concept of roadmap.concepts) {
    if (oriented.has(concept.id)) continue;
    const prerequisiteCount = ancestorsByConcept.get(concept.id)?.size ?? 0;
    const descendantCount = unorientedDescendantCounts.get(concept.id) ?? 0;
    const score = Math.min(prerequisiteCount, descendantCount);
    if (
      score > selectedScore ||
      (score === selectedScore && selectedId !== null && concept.id < selectedId)
    ) {
      selectedId = concept.id;
      selectedScore = score;
    }
  }
  return selectedId;
}

import type { EvidenceValidity, EvidenceVerdict } from './evidence.js';
import type {
  PretestOrientation,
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
  /** Answer order breaks ties between observations made at the same instant, even when grades arrive out of order. */
  readonly sequence?: number;
  /** `exercise` marks a direct check after the pretest: the newest observation of a target and revision prevails. */
  readonly source?: 'pretest' | 'exercise';
  /** The pretest run of an answer: a later run that asked the same target and revision again replaces the earlier runs' answers there. */
  readonly assessmentRunId?: string;
  /** A follow-up on the basics can orient this target, never the entire node. */
  readonly followUp?: boolean;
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

function withOrientationId(runId: string, input: Omit<PretestOrientation, 'id'>): PretestOrientation {
  const id = JSON.stringify([
    runId,
    input.roadmapVersion,
    input.origin,
    input.conceptId,
    input.status,
    input.targetRevisions,
    input.supportOrientationIds,
    input.supportEvidenceIds,
  ]);
  return { id, ...input };
}

export function classifyPretest(input: ClassifyPretestInput): PretestOrientation[] {
  const occurredAt = input.now.toISOString();
  const conceptById = new Map(input.roadmap.concepts.map((concept) => [concept.id, concept]));
  const ancestorsByConcept = transitiveAncestorsByConcept(input.roadmap, conceptById);
  const targetsById = new Map(input.roadmap.targets.map((target) => [target.id, target]));
  const targetsByConcept = Map.groupBy(input.roadmap.targets, (target) => target.conceptId);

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
    const responses = responsesByConcept.get(conceptId) ?? [];
    responses.sort((left, right) => compareText(left.observedAt, right.observedAt) || (left.sequence ?? 0) - (right.sequence ?? 0) || compareText(left.evidenceId, right.evidenceId));
    // Keep the latest uninterrupted run on each target. Each study exercise is a fresh check on its own.
    const firstCurrent = new Map<string, number>();
    for (const [index, response] of responses.entries()) {
      const start = firstCurrent.get(response.targetId);
      const previous = start === undefined ? undefined : responses[start];
      if (!previous || response.source === 'exercise' || previous.source === 'exercise' || response.assessmentRunId !== previous.assessmentRunId) {
        firstCurrent.set(response.targetId, index);
      }
    }
    // A successful redo replaces the fallback it no longer needs, not independent observations of another target.
    const redo = responses.findLastIndex((response) => response.source === 'pretest' && !response.followUp && response.verdict === 'pass');
    const deciding: PretestResponseObservation[] = [];
    const superseded: PretestResponseObservation[] = [];
    for (const [index, response] of responses.entries()) {
      if (index < firstCurrent.get(response.targetId)! || (response.followUp && index < redo)) superseded.push(response);
      else deciding.push(response);
    }
    const hasDifficulty = deciding.some(({ verdict }) => verdict === 'partial' || verdict === 'fail');
    const passes = deciding.filter(({ verdict }) => verdict === 'pass');
    const primaryPass = passes.some((response) => !response.followUp && (response.source !== 'exercise'
      || !responses.some((other) => other.targetId === response.targetId && other.followUp)));
    let status: PretestOrientation['status'] = 'unassessed';
    if (hasDifficulty) status = 'needs_check';
    else if (primaryPass && deciding.every(({ verdict }) => verdict === 'pass')) status = 'verified_l2';
    const supportingResponses = status === 'verified_l2' ? passes : deciding;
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
      ...(response.followUp ? { followUp: true } : {}),
    });
    orientations.push(withOrientationId(input.runId, {
      conceptId,
      origin: 'direct',
      status,
      roadmapVersion: input.roadmap.version,
      targetRevisions,
      supportEvidenceIds: supportingResponses.map(({ evidenceId }) => evidenceId),
      supportOrientationIds: [],
      supportResponses: supportingResponses.map(describe),
      ...(superseded.length > 0 ? { supersededResponses: superseded.map(describe) } : {}),
      occurredAt,
    }));
  }

  const directOrientationByConcept = new Map(orientations.map((orientation) => [orientation.conceptId, orientation]));

  const supportingOrientationsByAncestor = new Map<string, PretestOrientation[]>();
  for (const orientation of orientations) {
    if (orientation.status !== 'verified_l2') continue;
    for (const ancestorId of ancestorsByConcept.get(orientation.conceptId) ?? []) {
      const direct = directOrientationByConcept.get(ancestorId);
      if (direct?.status === 'needs_check' || direct?.status === 'verified_l2') continue;
      if (!targetsByConcept.has(ancestorId)) continue;
      const supporting = supportingOrientationsByAncestor.get(ancestorId) ?? [];
      supporting.push(orientation);
      supportingOrientationsByAncestor.set(ancestorId, supporting);
    }
  }

  for (const [conceptId, supportingOrientations] of supportingOrientationsByAncestor) {
    const targetRevisions = targetsByConcept.get(conceptId)!
      .sort((left, right) => compareText(left.id, right.id))
      .map(({ id, revision }) => ({ targetId: id, revision }));
    const supporting = supportingOrientations.sort((left, right) =>
      compareText(left.conceptId, right.conceptId) || compareText(left.id, right.id),
    );
    // Each evidence was admitted once and belongs to just one directly observed concept.
    const supportResponses = supporting.flatMap((orientation) => orientation.supportResponses).sort((left, right) =>
      compareText(left.occurredAt, right.occurredAt) || compareText(left.evidenceId, right.evidenceId),
    );
    orientations.push(withOrientationId(input.runId, {
      conceptId,
      origin: 'inferred',
      status: 'presumed_known',
      roadmapVersion: input.roadmap.version,
      targetRevisions,
      supportEvidenceIds: supportResponses.map(({ evidenceId }) => evidenceId).sort(compareText),
      supportOrientationIds: supporting.map(({ id }) => id),
      supportResponses,
      occurredAt,
    }));
  }

  orientations.sort((left, right) =>
    compareText(left.conceptId, right.conceptId) || compareText(left.origin, right.origin),
  );
  return orientations;
}

/** A probe is answered in one or two sentences: the preparation asks for an item estimated within this, and refuses a longer one. */
export const PRETEST_MAX_DURATION_SECONDS = 45;

/** The most questions a pretest ever asks, whatever the size of the roadmap. */
const PRETEST_QUESTION_CAP = 15;

/**
 * The first target a pretest asks of a concept: the one with the highest required level, the last in roadmap order among
 * equals. `null` for a concept without targets, which is never asked.
 */
export function pretestProbeTarget<Target extends RoadmapTarget>(roadmap: { readonly targets: readonly Target[] }, conceptId: string): Target | null {
  let probe: Target | null = null;
  for (const target of roadmap.targets) {
    if (target.conceptId === conceptId && (!probe || target.requiredLevel >= probe.requiredLevel)) probe = target;
  }
  return probe;
}

/** After a missed probe, ask about the first target at the lowest strictly easier required level. */
export function pretestBaseTarget<Target extends RoadmapTarget>(targets: readonly Target[], probe: Target): Target | null {
  let base: Target | null = null;
  for (const target of targets) {
    if (target.conceptId === probe.conceptId && target.requiredLevel < (base ?? probe).requiredLevel) base = target;
  }
  return base;
}

/** One primary probe per node, plus at most one follow-up where the levels differ. */
export function pretestQuestionLimit(roadmap: RoadmapStructure): number {
  let limit = 0;
  for (const targets of Map.groupBy(roadmap.targets, (target) => target.conceptId).values()) {
    limit += targets.some((target) => target.requiredLevel !== targets[0]!.requiredLevel) ? 2 : 1;
    if (limit >= PRETEST_QUESTION_CAP) return PRETEST_QUESTION_CAP;
  }
  return limit;
}

/**
 * The next concept of a pretest: start from the foundations and climb only on correct answers. Candidates are the unoriented
 * concepts whose direct prerequisites were all passed in this run (one of their targets answered `pass`: the probe chosen when it was
 * asked, whatever a later patch makes the probe); roots always qualify. The candidate with the fewest transitive ancestors comes first,
 * then the earliest in roadmap order. `null` when none qualifies.
 */
export function selectPretestConcept(
  roadmap: RoadmapStructure,
  orientedConceptIds: readonly string[],
  passedTargetIds: readonly string[],
): string | null {
  const conceptsById = new Map(roadmap.concepts.map((concept) => [concept.id, concept]));
  const oriented = new Set(orientedConceptIds);
  const passedTargets = new Set(passedTargetIds);
  const ancestorsByConcept = transitiveAncestorsByConcept(roadmap, conceptsById);
  // A concept without targets cannot be answered: it counts as passed when its own prerequisites are (the graph is acyclic).
  const passed = (conceptId: string): boolean => {
    const targets = roadmap.targets.filter((target) => target.conceptId === conceptId);
    if (targets.length === 0) return (conceptsById.get(conceptId)?.prerequisiteIds ?? []).every(passed);
    return targets.some((target) => passedTargets.has(target.id));
  };

  let selectedId: string | null = null;
  let selectedAncestors = Infinity;
  for (const concept of roadmap.concepts) {
    if (oriented.has(concept.id) || !concept.prerequisiteIds.every(passed)) continue;
    const ancestorCount = ancestorsByConcept.get(concept.id)?.size ?? 0;
    if (ancestorCount < selectedAncestors) {
      selectedId = concept.id;
      selectedAncestors = ancestorCount;
    }
  }
  return selectedId;
}

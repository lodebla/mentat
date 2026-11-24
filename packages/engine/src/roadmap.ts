import { isRecord } from './type-guards';
import type { RoadmapTarget } from './progress.js';
import type { CodeRef, CodeRefValidation } from './repository-references.js';

export interface RoadmapConceptDraft {
  readonly id: string;
  readonly title: string;
  readonly estimatedMinutes: number;
  readonly prerequisiteIds: readonly string[];
  readonly codeRefs?: readonly CodeRef[];
}

export interface RoadmapProposalTarget extends RoadmapTarget {
  readonly statement: string;
}

export interface RoadmapPerformance {
  readonly id: string;
  readonly description: string;
  readonly conceptIds: readonly string[];
}

export interface ArchivedRoadmapConcept {
  readonly concept: RoadmapConceptDraft;
  readonly targetIds: readonly string[];
  readonly archivedAt: string;
}

export interface ArchivedRoadmapTarget {
  readonly target: RoadmapProposalTarget;
  readonly archivedAt: string;
}

export interface RoadmapTargetRevision {
  readonly target: RoadmapProposalTarget;
  readonly supersededAt: string;
  readonly supersededByRevision: string;
}

export interface RoadmapProposal {
  readonly version: string;
  readonly concepts: readonly RoadmapConceptDraft[];
  readonly targets: readonly RoadmapProposalTarget[];
  readonly performances: readonly RoadmapPerformance[];
  readonly archivedConcepts?: readonly ArchivedRoadmapConcept[];
  readonly archivedTargets?: readonly ArchivedRoadmapTarget[];
  readonly targetRevisionHistory?: readonly RoadmapTargetRevision[];
}

/** Distinct required concepts in prerequisite-first order. */
export function performanceConcepts(roadmap: RoadmapProposal, performance: RoadmapPerformance): string[] {
  const concepts = new Map(roadmap.concepts.map((concept) => [concept.id, concept]));
  const visited = new Set<string>();
  const result: string[] = [];
  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    const concept = concepts.get(id);
    if (!concept) return;
    for (const prerequisiteId of concept.prerequisiteIds) visit(prerequisiteId);
    result.push(id);
  }
  for (const id of performance.conceptIds) visit(id);
  return result;
}

export type RoadmapIssueSeverity = 'blocking' | 'warning';

export type RoadmapIssueLocation =
  | { readonly kind: 'roadmap' }
  | { readonly kind: 'concept'; readonly id?: string; readonly index: number }
  | { readonly kind: 'target'; readonly id?: string; readonly index: number }
  | { readonly kind: 'performance'; readonly id?: string; readonly index: number };

export interface RoadmapIssue {
  readonly code: string;
  readonly control: string;
  readonly severity: RoadmapIssueSeverity;
  readonly message: string;
  readonly affected: readonly RoadmapIssueLocation[];
}

export interface RoadmapCodeRefFact {
  readonly conceptId: string;
  readonly validation: CodeRefValidation;
}

export interface RoadmapValidationOptions {
  readonly codeRefFacts?: readonly RoadmapCodeRefFact[];
}

export interface RoadmapValidationResult {
  readonly status: 'usable' | 'usable_with_warnings' | 'blocked';
  readonly usable: boolean;
  readonly proposal: RoadmapProposal | null;
  readonly issues: readonly RoadmapIssue[];
}

export interface RoadmapTargetAssignment {
  readonly targetId: string;
  readonly conceptId: string;
}

export interface RoadmapReferenceRewrite {
  readonly owner: { readonly kind: 'concept' | 'performance'; readonly id: string };
  readonly replacedConceptId: string;
  readonly replacementConceptIds: readonly string[];
}

export type RoadmapPatchOperation =
  | {
      readonly type: 'add_concept';
      readonly concept: RoadmapConceptDraft;
      readonly targets: readonly Omit<RoadmapProposalTarget, 'conceptId'>[];
    }
  | { readonly type: 'remove_concept'; readonly conceptId: string }
  | { readonly type: 'add_prerequisite'; readonly conceptId: string; readonly prerequisiteId: string }
  | { readonly type: 'remove_prerequisite'; readonly conceptId: string; readonly prerequisiteId: string }
  | {
      readonly type: 'split_concept';
      readonly conceptId: string;
      readonly concepts: readonly RoadmapConceptDraft[];
      readonly targetAssignments: readonly RoadmapTargetAssignment[];
    }
  | {
      readonly type: 'merge_concepts';
      readonly conceptIds: readonly string[];
      readonly concept: RoadmapConceptDraft;
    }
  | {
      readonly type: 'update_target';
      readonly targetId: string;
      readonly change:
        | { readonly kind: 'same_objective'; readonly statement: string; readonly requiredLevel: 2 | 3 }
        | {
            readonly kind: 'new_objective';
            readonly target: Omit<RoadmapProposalTarget, 'conceptId'>;
          };
    }
  | { readonly type: 'upsert_performance'; readonly performance: RoadmapPerformance }
  | { readonly type: 'remove_performance'; readonly performanceId: string };

export type RoadmapPatchEffect =
  | {
      readonly type: 'concept_added';
      readonly conceptId: string;
      readonly targetIds: readonly string[];
      readonly targetProgress: 'new_targets_without_inherited_evidence';
    }
  | {
      readonly type: 'concept_archived';
      readonly conceptId: string;
      readonly targetIds: readonly string[];
      readonly evidencePreserved: true;
      readonly historicalMilestonesAndAccessesPreserved: true;
      readonly removedReferences: readonly RoadmapReferenceRewrite[];
    }
  | {
      readonly type: 'concepts_split';
      readonly sourceConceptId: string;
      readonly newConceptIds: readonly string[];
      readonly targetIds: readonly string[];
      readonly targetAssignments: readonly RoadmapTargetAssignment[];
      readonly targetProgress: 'derived_from_transferred_targets';
      readonly rewrittenReferences: readonly RoadmapReferenceRewrite[];
    }
  | {
      readonly type: 'concepts_merged';
      readonly sourceConceptIds: readonly string[];
      readonly mergedConceptId: string;
      readonly targetIds: readonly string[];
      readonly targetProgress: 'derived_from_transferred_targets';
      readonly rewrittenReferences: readonly RoadmapReferenceRewrite[];
    }
  | {
      readonly type: 'prerequisite_changed';
      readonly action: 'added' | 'removed';
      readonly conceptId: string;
      readonly prerequisiteId: string;
    }
  | {
      readonly type: 'target_revision_created';
      readonly targetId: string;
      readonly previousRevision: string;
      readonly currentRevision: string;
      readonly requiresReconfirmation: true;
      readonly historicalEvidencePreserved: true;
    }
  | {
      readonly type: 'target_replaced';
      readonly oldTargetId: string;
      readonly newTargetId: string;
      readonly archivedAt: string;
      readonly inheritedEvidence: false;
    }
  | {
      readonly type: 'performance_changed';
      readonly action: 'added' | 'updated' | 'removed';
      readonly performanceId: string;
      readonly previous?: RoadmapPerformance;
      readonly current?: RoadmapPerformance;
    };

export interface RoadmapPatchResult {
  readonly status: RoadmapValidationResult['status'];
  readonly committable: boolean;
  /** The full proposed structure for preview; null means an operation itself failed. */
  readonly proposal: RoadmapProposal | null;
  readonly validation: RoadmapValidationResult;
  readonly effects: readonly RoadmapPatchEffect[];
}

export interface CalculateRoadmapPatchInput extends RoadmapValidationOptions {
  readonly roadmap: RoadmapProposal;
  readonly operations: readonly RoadmapPatchOperation[];
  readonly now: Date;
}


function isNonemptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function issue(
  code: string,
  control: string,
  severity: RoadmapIssueSeverity,
  message: string,
  affected: readonly RoadmapIssueLocation[],
): RoadmapIssue {
  return { code, control, severity, message, affected };
}

function rootLocation(): RoadmapIssueLocation {
  return { kind: 'roadmap' };
}

function conceptLocation(id: string | undefined, index: number): RoadmapIssueLocation {
  return id === undefined ? { kind: 'concept', index } : { kind: 'concept', id, index };
}

function targetLocation(id: string | undefined, index: number): RoadmapIssueLocation {
  return id === undefined ? { kind: 'target', index } : { kind: 'target', id, index };
}

function performanceLocation(id: string | undefined, index: number): RoadmapIssueLocation {
  return id === undefined ? { kind: 'performance', index } : { kind: 'performance', id, index };
}

function requiredFieldIssue(field: string, location: RoadmapIssueLocation): RoadmapIssue {
  return issue(
    'required_field_missing',
    'format',
    'blocking',
    `The required field ${field} is missing or invalid.`,
    [location],
  );
}

function parseCodeRef(value: unknown): CodeRef | null {
  if (!isRecord(value) || !isNonemptyString(value.path)) return null;
  const { startLine, endLine } = value;
  if (
    (startLine !== undefined && (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1)) ||
    (endLine !== undefined && (typeof endLine !== 'number' || !Number.isInteger(endLine) || endLine < 1)) ||
    (startLine !== undefined && endLine !== undefined && startLine > endLine)
  ) {
    return null;
  }
  return {
    path: value.path,
    ...(startLine === undefined ? {} : { startLine }),
    ...(endLine === undefined ? {} : { endLine }),
  };
}

function parseProposal(value: unknown, issues: RoadmapIssue[]): RoadmapProposal | null {
  if (!isRecord(value)) {
    issues.push(issue('invalid_roadmap_format', 'format', 'blocking', 'The roadmap must be an object.', [rootLocation()]));
    return null;
  }

  let validShape = true;
  const version = value.version;
  if (!isNonemptyString(version)) {
    issues.push(requiredFieldIssue('version', rootLocation()));
    validShape = false;
  }
  const conceptsValue = value.concepts;
  const targetsValue = value.targets;
  const performancesValue = value.performances;
  for (const [field, candidate] of [['concepts', conceptsValue], ['targets', targetsValue], ['performances', performancesValue]] as const) {
    if (!Array.isArray(candidate)) {
      issues.push(issue('invalid_collection', 'format', 'blocking', `The ${field} field must be an array.`, [rootLocation()]));
      validShape = false;
    }
  }
  const concepts: RoadmapConceptDraft[] = [];
  const targets: RoadmapProposalTarget[] = [];
  const performances: RoadmapPerformance[] = [];

  if (Array.isArray(conceptsValue)) {
    conceptsValue.forEach((candidate, index) => {
      const record = isRecord(candidate) ? candidate : null;
      const id = record && isNonemptyString(record.id) ? record.id : undefined;
      const location = conceptLocation(id, index);
      if (record === null) {
        issues.push(issue('invalid_concept_format', 'format', 'blocking', 'Each concept must be an object.', [location]));
        validShape = false;
        return;
      }
      const title = record.title;
      const estimatedMinutes = record.estimatedMinutes;
      const prerequisiteIds = record.prerequisiteIds;
      let codeRefs: CodeRef[] | undefined;
      if (!isNonemptyString(id)) {
        issues.push(requiredFieldIssue('concept.id', location));
        validShape = false;
      }
      if (!isNonemptyString(title)) {
        issues.push(requiredFieldIssue('concept.title', location));
        validShape = false;
      }
      if (!isFiniteNumber(estimatedMinutes)) {
        issues.push(requiredFieldIssue('concept.estimatedMinutes', location));
        validShape = false;
      }
      if (!Array.isArray(prerequisiteIds) || prerequisiteIds.some((entry) => !isNonemptyString(entry))) {
        issues.push(requiredFieldIssue('concept.prerequisiteIds', location));
        validShape = false;
      }
      if (record.codeRefs !== undefined) {
        if (!Array.isArray(record.codeRefs)) {
          issues.push(issue('invalid_code_reference_format', 'repository', 'blocking', 'Concept code references must be an array.', [location]));
          validShape = false;
        } else {
          codeRefs = [];
          record.codeRefs.forEach((reference) => {
            const parsed = parseCodeRef(reference);
            if (parsed === null) {
              issues.push(issue('invalid_code_reference_format', 'repository', 'blocking', 'A code reference has an invalid path or line interval.', [location]));
              validShape = false;
            } else {
              codeRefs?.push(parsed);
            }
          });
        }
      }
      if (
        isNonemptyString(id) && isNonemptyString(title) && isFiniteNumber(estimatedMinutes) &&
        Array.isArray(prerequisiteIds) && prerequisiteIds.every(isNonemptyString)
      ) {
        concepts.push({
          id,
          title,
          estimatedMinutes,
          prerequisiteIds: [...prerequisiteIds],
          ...(codeRefs === undefined ? {} : { codeRefs }),
        });
      }
    });
  }

  if (Array.isArray(targetsValue)) {
    targetsValue.forEach((candidate, index) => {
      const record = isRecord(candidate) ? candidate : null;
      const id = record && isNonemptyString(record.id) ? record.id : undefined;
      const location = targetLocation(id, index);
      if (record === null) {
        issues.push(issue('invalid_target_format', 'format', 'blocking', 'Each target must be an object.', [location]));
        validShape = false;
        return;
      }
      const conceptId = record.conceptId;
      const statement = record.statement;
      const revision = record.revision;
      const requiredLevel = record.requiredLevel;
      if (!isNonemptyString(id)) {
        issues.push(requiredFieldIssue('target.id', location));
        validShape = false;
      }
      if (!isNonemptyString(conceptId)) {
        issues.push(requiredFieldIssue('target.conceptId', location));
        validShape = false;
      }
      if (!isNonemptyString(statement)) {
        issues.push(requiredFieldIssue('target.statement', location));
        validShape = false;
      }
      if (!isNonemptyString(revision)) {
        issues.push(requiredFieldIssue('target.revision', location));
        validShape = false;
      }
      if (requiredLevel !== 2 && requiredLevel !== 3) {
        issues.push(issue('invalid_required_level', 'targets', 'blocking', 'A target must require level 2 or 3.', [location]));
        validShape = false;
      }
      if (
        isNonemptyString(id) && isNonemptyString(conceptId) && isNonemptyString(statement) &&
        isNonemptyString(revision) && (requiredLevel === 2 || requiredLevel === 3)
      ) {
        targets.push({ id, conceptId, statement, revision, requiredLevel });
      }
    });
  }

  if (Array.isArray(performancesValue)) {
    performancesValue.forEach((candidate, index) => {
      const record = isRecord(candidate) ? candidate : null;
      const id = record && isNonemptyString(record.id) ? record.id : undefined;
      const location = performanceLocation(id, index);
      if (record === null) {
        issues.push(issue('invalid_performance_format', 'format', 'blocking', 'Each performance must be an object.', [location]));
        validShape = false;
        return;
      }
      const description = record.description;
      const conceptIds = record.conceptIds;
      if (!isNonemptyString(id)) {
        issues.push(requiredFieldIssue('performance.id', location));
        validShape = false;
      }
      if (!isNonemptyString(description)) {
        issues.push(requiredFieldIssue('performance.description', location));
        validShape = false;
      }
      if (!Array.isArray(conceptIds) || conceptIds.some((entry) => !isNonemptyString(entry))) {
        issues.push(requiredFieldIssue('performance.conceptIds', location));
        validShape = false;
      }
      if (isNonemptyString(id) && isNonemptyString(description) && Array.isArray(conceptIds) && conceptIds.every(isNonemptyString)) {
        performances.push({ id, description, conceptIds: [...conceptIds] });
      }
    });
  }

  if (!validShape || !isNonemptyString(version)) return null;

  const optionalArray = <T>(field: string, parse: (item: unknown) => T | null): T[] => {
    const candidate = value[field];
    if (candidate === undefined) return [];
    if (!Array.isArray(candidate)) {
      issues.push(issue('invalid_archive_format', 'format', 'blocking', `The ${field} field must be an array.`, [rootLocation()]));
      return [];
    }
    const parsed: T[] = [];
    for (const item of candidate) {
      const result = parse(item);
      if (result === null) {
        issues.push(issue('invalid_archive_format', 'format', 'blocking', `The ${field} field contains an invalid record.`, [rootLocation()]));
        continue;
      }
      parsed.push(result);
    }
    return parsed;
  };
  const archivedConcepts = optionalArray('archivedConcepts', (item): ArchivedRoadmapConcept | null => {
    if (!isRecord(item) || !isRecord(item.concept) || !isNonemptyString(item.archivedAt) || !Array.isArray(item.targetIds)) return null;
    const archivedConcept = item.concept;
    if (
      !isNonemptyString(archivedConcept.id) || !isNonemptyString(archivedConcept.title) ||
      !isFiniteNumber(archivedConcept.estimatedMinutes) || !Array.isArray(archivedConcept.prerequisiteIds) ||
      !archivedConcept.prerequisiteIds.every(isNonemptyString) || !item.targetIds.every(isNonemptyString)
    ) return null;
    const refs = archivedConcept.codeRefs === undefined ? undefined : Array.isArray(archivedConcept.codeRefs)
      ? archivedConcept.codeRefs.map(parseCodeRef)
      : null;
    if (refs === null || refs?.some((reference) => reference === null)) return null;
    return {
      concept: {
        id: archivedConcept.id,
        title: archivedConcept.title,
        estimatedMinutes: archivedConcept.estimatedMinutes,
        prerequisiteIds: [...archivedConcept.prerequisiteIds],
        ...(refs === undefined ? {} : { codeRefs: refs as CodeRef[] }),
      },
      targetIds: [...item.targetIds],
      archivedAt: item.archivedAt,
    };
  });
  const archivedTargets = optionalArray('archivedTargets', (item): ArchivedRoadmapTarget | null => {
    if (!isRecord(item) || !isNonemptyString(item.archivedAt) || !isRecord(item.target)) return null;
    const target = parseArchivedTarget(item.target);
    return target === null ? null : { target, archivedAt: item.archivedAt };
  });
  const targetRevisionHistory = optionalArray('targetRevisionHistory', (item): RoadmapTargetRevision | null => {
    if (!isRecord(item) || !isNonemptyString(item.supersededAt) || !isNonemptyString(item.supersededByRevision) || !isRecord(item.target)) return null;
    const target = parseArchivedTarget(item.target);
    return target === null ? null : { target, supersededAt: item.supersededAt, supersededByRevision: item.supersededByRevision };
  });
  const proposal: RoadmapProposal = {
    version,
    concepts,
    targets,
    performances,
    ...(archivedConcepts.length === 0 ? {} : { archivedConcepts }),
    ...(archivedTargets.length === 0 ? {} : { archivedTargets }),
    ...(targetRevisionHistory.length === 0 ? {} : { targetRevisionHistory }),
  };
  return proposal;
}

function parseArchivedTarget(value: Record<string, unknown>): RoadmapProposalTarget | null {
  const { id, conceptId, statement, revision, requiredLevel } = value;
  if (
    !isNonemptyString(id) || !isNonemptyString(conceptId) || !isNonemptyString(statement) ||
    !isNonemptyString(revision) || (requiredLevel !== 2 && requiredLevel !== 3)
  ) return null;
  return { id, conceptId, statement, revision, requiredLevel };
}

function codeRefKey(reference: CodeRef): string {
  return `${reference.path}\u0000${reference.startLine ?? ''}\u0000${reference.endLine ?? ''}`;
}

function verifiedCodeRefs(
  proposal: RoadmapProposal,
  facts: readonly RoadmapCodeRefFact[] | undefined,
  issues: RoadmapIssue[],
): RoadmapProposal {
  const concepts = proposal.concepts.map((concept, index) => {
    if (concept.codeRefs === undefined) return concept;
    const references: CodeRef[] = [];
    for (const reference of concept.codeRefs) {
      const matching = facts?.filter((fact) => fact.conceptId === concept.id && codeRefKey(fact.validation.reference) === codeRefKey(reference)) ?? [];
      const location = conceptLocation(concept.id, index);
      if (matching.length === 0) {
        issues.push(issue('unverified_code_reference', 'repository', 'warning', 'A code reference without a Repository verification fact was removed.', [location]));
      } else if (matching.length > 1) {
        issues.push(issue('ambiguous_code_reference_verification', 'repository', 'warning', 'A code reference with ambiguous Repository verification facts was removed.', [location]));
      } else if (matching[0]?.validation.status === 'valid') {
        references.push({ ...reference });
      } else {
        issues.push(issue('invalid_code_reference', 'repository', 'warning', 'A code reference that Repository could not verify was removed.', [location]));
      }
    }
    return { ...concept, codeRefs: references };
  });
  return { ...proposal, concepts };
}

function normalizedTitle(title: string): string {
  return title.normalize('NFD').replace(/\p{Diacritic}/gu, '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function duplicateIssues<T>(
  records: readonly T[],
  getId: (record: T) => string,
  locationAt: (id: string, index: number) => RoadmapIssueLocation,
  code: string,
  entityName: string,
  issues: RoadmapIssue[],
): void {
  const firstIndexById = new Map<string, number>();
  records.forEach((record, index) => {
    const id = getId(record);
    const firstIndex = firstIndexById.get(id);
    if (firstIndex === undefined) {
      firstIndexById.set(id, index);
    } else {
      issues.push(issue(
        code,
        'identity',
        'blocking',
        `The ${entityName} ID ${id} is not unique.`,
        [locationAt(id, firstIndex), locationAt(id, index)],
      ));
    }
  });
}

function cyclePaths(concepts: readonly RoadmapConceptDraft[]): string[][] {
  const byId = new Map(concepts.map((concept) => [concept.id, concept]));
  const state = new Map<string, 0 | 1 | 2>();
  const stack: string[] = [];
  const paths = new Map<string, string[]>();
  const visit = (id: string): void => {
    state.set(id, 1);
    stack.push(id);
    for (const prerequisiteId of byId.get(id)?.prerequisiteIds ?? []) {
      if (!byId.has(prerequisiteId)) continue;
      if ((state.get(prerequisiteId) ?? 0) === 0) {
        visit(prerequisiteId);
      } else if (state.get(prerequisiteId) === 1) {
        const start = stack.indexOf(prerequisiteId);
        const path = stack.slice(start);
        const signature = [...path].sort().join('\u0000');
        paths.set(signature, path);
      }
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const concept of concepts) {
    if ((state.get(concept.id) ?? 0) === 0) visit(concept.id);
  }
  return [...paths.values()];
}

function runStructuralChecks(proposal: RoadmapProposal, issues: RoadmapIssue[]): void {
  const conceptIndex = new Map(proposal.concepts.map((concept, index) => [concept.id, index]));
  const targetIndex = new Map(proposal.targets.map((target, index) => [target.id, index]));

  duplicateIssues(proposal.concepts, ({ id }) => id, conceptLocation, 'duplicate_concept_id', 'concept', issues);
  duplicateIssues(proposal.targets, ({ id }) => id, targetLocation, 'duplicate_target_id', 'target', issues);
  duplicateIssues(proposal.performances, ({ id }) => id, performanceLocation, 'duplicate_performance_id', 'performance', issues);

  const conceptsByTargetId = new Map<string, Set<string>>();
  proposal.targets.forEach((target) => {
    const conceptIds = conceptsByTargetId.get(target.id) ?? new Set<string>();
    conceptIds.add(target.conceptId);
    conceptsByTargetId.set(target.id, conceptIds);
    if (!conceptIndex.has(target.conceptId)) {
      issues.push(issue('unknown_target_concept', 'references', 'blocking', 'A target points to a concept that does not exist.', [
        targetLocation(target.id, targetIndex.get(target.id) ?? 0),
      ]));
    }
  });
  for (const [targetId, conceptIds] of conceptsByTargetId) {
    if (conceptIds.size > 1) {
      issues.push(issue(
        'target_shared_between_concepts',
        'targets',
        'blocking',
        `Target ${targetId} is assigned to more than one concept.`,
        [
          targetLocation(targetId, targetIndex.get(targetId) ?? -1),
          ...[...conceptIds].map((id) => conceptLocation(id, conceptIndex.get(id) ?? 0)),
        ],
      ));
    }
  }

  const targetsByConcept = new Map<string, RoadmapProposalTarget[]>();
  for (const concept of proposal.concepts) targetsByConcept.set(concept.id, []);
  for (const target of proposal.targets) targetsByConcept.get(target.conceptId)?.push(target);
  for (const [index, concept] of proposal.concepts.entries()) {
    const location = conceptLocation(concept.id, index);
    for (const prerequisiteId of concept.prerequisiteIds) {
      if (!conceptIndex.has(prerequisiteId)) {
        issues.push(issue('unknown_prerequisite', 'references', 'blocking', 'A prerequisite points to a concept that does not exist.', [
          location,
          conceptLocation(prerequisiteId, conceptIndex.get(prerequisiteId) ?? -1),
        ]));
      }
    }
    const targetCount = targetsByConcept.get(concept.id)?.length ?? 0;
    if (targetCount === 0) {
      issues.push(issue('zero_targets', 'targets', 'blocking', 'A concept must have at least one target.', [location]));
    } else if (targetCount < 3 || targetCount > 7) {
      issues.push(issue('target_count_outside_recommended_range', 'targets', 'warning', 'A concept has a nonzero number of targets outside the recommended range of 3–7.', [location]));
    }
    if (concept.estimatedMinutes < 20 || concept.estimatedMinutes > 45) {
      issues.push(issue('duration_outside_recommended_range', 'duration', 'warning', 'A concept duration is outside the recommended 20–45 minutes.', [location]));
    }
  }

  for (const target of proposal.targets) {
    if (target.requiredLevel !== 2 && target.requiredLevel !== 3) {
      issues.push(issue('invalid_required_level', 'targets', 'blocking', 'A target must require level 2 or 3.', [
        targetLocation(target.id, targetIndex.get(target.id) ?? 0),
      ]));
    }
  }

  for (const cycle of cyclePaths(proposal.concepts)) {
    issues.push(issue(
      'cycle',
      'acyclicity',
      'blocking',
      'The prerequisite graph contains a cycle.',
      cycle.map((id) => conceptLocation(id, conceptIndex.get(id) ?? 0)),
    ));
  }

  const usefulConcepts = new Set<string>();
  for (const [index, performance] of proposal.performances.entries()) {
    const location = performanceLocation(performance.id, index);
    if (performance.conceptIds.length === 0) {
      issues.push(issue('performance_without_required_concepts', 'coverage', 'warning', 'A performance is not covered by any concept.', [location]));
    }
    for (const conceptId of performance.conceptIds) {
      if (!conceptIndex.has(conceptId)) {
        issues.push(issue('unknown_performance_concept', 'references', 'blocking', 'A performance requires a concept that does not exist.', [
          location,
          conceptLocation(conceptId, conceptIndex.get(conceptId) ?? -1),
        ]));
      }
      const pending = [conceptId];
      while (pending.length > 0) {
        const current = pending.pop();
        if (current === undefined || usefulConcepts.has(current) || !conceptIndex.has(current)) continue;
        usefulConcepts.add(current);
        for (const prerequisiteId of proposal.concepts[conceptIndex.get(current) ?? 0]?.prerequisiteIds ?? []) {
          pending.push(prerequisiteId);
        }
      }
    }
  }
  proposal.concepts.forEach((concept, index) => {
    if (!usefulConcepts.has(concept.id)) {
      issues.push(issue('unused_concept', 'utility', 'warning', 'A concept does not contribute to any performance.', [conceptLocation(concept.id, index)]));
    }
  });

  const titleGroups = new Map<string, number[]>();
  proposal.concepts.forEach((concept, index) => {
    const normalized = normalizedTitle(concept.title);
    const indices = titleGroups.get(normalized) ?? [];
    indices.push(index);
    titleGroups.set(normalized, indices);
  });
  for (const indices of titleGroups.values()) {
    if (indices.length > 1) {
      issues.push(issue(
        'duplicate_normalized_title',
        'titles',
        'warning',
        'Concept titles must be distinct after case, whitespace, and accent normalization.',
        indices.map((index) => conceptLocation(proposal.concepts[index]?.id, index)),
      ));
    }
  }

}

function validationResult(proposal: RoadmapProposal | null, issues: readonly RoadmapIssue[]): RoadmapValidationResult {
  const blocked = issues.some(({ severity }) => severity === 'blocking');
  const hasWarnings = issues.some(({ severity }) => severity === 'warning');
  return {
    status: blocked ? 'blocked' : hasWarnings ? 'usable_with_warnings' : 'usable',
    usable: !blocked,
    proposal,
    issues,
  };
}

export function validateRoadmap(value: unknown, options: RoadmapValidationOptions = {}): RoadmapValidationResult {
  const issues: RoadmapIssue[] = [];
  const parsed = parseProposal(value, issues);
  if (parsed === null) return validationResult(null, issues);
  const sanitized = verifiedCodeRefs(parsed, options.codeRefFacts, issues);
  runStructuralChecks(sanitized, issues);
  return validationResult(sanitized, issues);
}

function cloneConcept(concept: RoadmapConceptDraft): RoadmapConceptDraft {
  return {
    ...concept,
    prerequisiteIds: [...concept.prerequisiteIds],
    ...(concept.codeRefs === undefined ? {} : { codeRefs: concept.codeRefs.map((reference) => ({ ...reference })) }),
  };
}

function cloneTarget(target: RoadmapProposalTarget): RoadmapProposalTarget {
  return { ...target };
}

function clonePerformance(performance: RoadmapPerformance): RoadmapPerformance {
  return { ...performance, conceptIds: [...performance.conceptIds] };
}

function cloneProposal(roadmap: RoadmapProposal): RoadmapProposal {
  return {
    version: roadmap.version,
    concepts: roadmap.concepts.map(cloneConcept),
    targets: roadmap.targets.map(cloneTarget),
    performances: roadmap.performances.map(clonePerformance),
    ...(roadmap.archivedConcepts === undefined ? {} : {
      archivedConcepts: roadmap.archivedConcepts.map((entry) => ({
        concept: cloneConcept(entry.concept),
        targetIds: [...entry.targetIds],
        archivedAt: entry.archivedAt,
      })),
    }),
    ...(roadmap.archivedTargets === undefined ? {} : {
      archivedTargets: roadmap.archivedTargets.map((entry) => ({ target: cloneTarget(entry.target), archivedAt: entry.archivedAt })),
    }),
    ...(roadmap.targetRevisionHistory === undefined ? {} : {
      targetRevisionHistory: roadmap.targetRevisionHistory.map((entry) => ({
        target: cloneTarget(entry.target),
        supersededAt: entry.supersededAt,
        supersededByRevision: entry.supersededByRevision,
      })),
    }),
  };
}

interface PatchFault {
  readonly code: string;
  readonly message: string;
  readonly affected: readonly RoadmapIssueLocation[];
}

class RoadmapPatchFault extends Error implements PatchFault {
  constructor(
    readonly code: string,
    message: string,
    readonly affected: readonly RoadmapIssueLocation[],
  ) {
    super(message);
  }
}

function failPatch(code: string, message: string, affected: readonly RoadmapIssueLocation[]): never {
  throw new RoadmapPatchFault(code, message, affected);
}

function findConcept(roadmap: RoadmapProposal, conceptId: string): RoadmapConceptDraft {
  const concept = roadmap.concepts.find((entry) => entry.id === conceptId);
  if (concept === undefined) {
    failPatch('patch_operation_failed', `Concept ${conceptId} does not exist.`, [conceptLocation(conceptId, -1)]);
  }
  return concept;
}

function ensureConceptIdAvailable(roadmap: RoadmapProposal, conceptId: string): void {
  if (roadmap.concepts.some(({ id }) => id === conceptId) || roadmap.archivedConcepts?.some(({ concept }) => concept.id === conceptId)) {
    failPatch('patch_operation_failed', `Concept ID ${conceptId} has already been used.`, [conceptLocation(conceptId, -1)]);
  }
}

function ensureTargetIdAvailable(roadmap: RoadmapProposal, targetId: string): void {
  if (roadmap.targets.some(({ id }) => id === targetId) || roadmap.archivedTargets?.some(({ target }) => target.id === targetId)) {
    failPatch('patch_operation_failed', `Target ID ${targetId} has already been used.`, [targetLocation(targetId, -1)]);
  }
}

function replaceReferences(
  roadmap: RoadmapProposal,
  replacedConceptIds: ReadonlySet<string>,
  replacements: readonly string[],
): { concepts: RoadmapConceptDraft[]; performances: RoadmapPerformance[] } {
  return {
    concepts: roadmap.concepts.map((concept) => {
      const prerequisites: string[] = [];
      for (const prerequisiteId of concept.prerequisiteIds) {
        if (!replacedConceptIds.has(prerequisiteId)) {
          prerequisites.push(prerequisiteId);
        } else {
          prerequisites.push(...replacements);
        }
      }
      return { ...concept, prerequisiteIds: [...new Set(prerequisites)] };
    }),
    performances: roadmap.performances.map((performance) => {
      const conceptIds: string[] = [];
      for (const conceptId of performance.conceptIds) {
        if (!replacedConceptIds.has(conceptId)) {
          conceptIds.push(conceptId);
        } else {
          conceptIds.push(...replacements);
        }
      }
      return { ...performance, conceptIds: [...new Set(conceptIds)] };
    }),
  };
}

function referenceRewrites(
  roadmap: RoadmapProposal,
  replacedConceptIds: ReadonlySet<string>,
  replacementConceptIds: readonly string[],
): RoadmapReferenceRewrite[] {
  const rewrites: RoadmapReferenceRewrite[] = [];
  for (const concept of roadmap.concepts) {
    if (replacedConceptIds.has(concept.id)) continue;
    for (const replacedConceptId of new Set(concept.prerequisiteIds.filter((id) => replacedConceptIds.has(id)))) {
      rewrites.push({
        owner: { kind: 'concept', id: concept.id },
        replacedConceptId,
        replacementConceptIds: [...replacementConceptIds],
      });
    }
  }
  for (const performance of roadmap.performances) {
    for (const replacedConceptId of new Set(performance.conceptIds.filter((id) => replacedConceptIds.has(id)))) {
      rewrites.push({
        owner: { kind: 'performance', id: performance.id },
        replacedConceptId,
        replacementConceptIds: [...replacementConceptIds],
      });
    }
  }
  return rewrites;
}

function archiveConcept(
  roadmap: RoadmapProposal,
  concept: RoadmapConceptDraft,
  targets: readonly RoadmapProposalTarget[],
  archivedAt: string,
): RoadmapProposal {
  return {
    ...roadmap,
    archivedConcepts: [
      ...(roadmap.archivedConcepts ?? []),
      { concept: cloneConcept(concept), targetIds: targets.map(({ id }) => id), archivedAt },
    ],
  };
}

function applyOperation(
  roadmap: RoadmapProposal,
  operation: RoadmapPatchOperation,
  now: string,
  effects: RoadmapPatchEffect[],
): RoadmapProposal {
  switch (operation.type) {
    case 'add_concept': {
      ensureConceptIdAvailable(roadmap, operation.concept.id);
      const targets = operation.targets.map((target) => ({ ...target, conceptId: operation.concept.id }));
      const ids = new Set<string>();
      for (const target of targets) {
        ensureTargetIdAvailable(roadmap, target.id);
        if (ids.has(target.id)) failPatch('patch_operation_failed', `Target ID ${target.id} is repeated in the added concept.`, [targetLocation(target.id, -1)]);
        ids.add(target.id);
      }
      effects.push({
        type: 'concept_added',
        conceptId: operation.concept.id,
        targetIds: targets.map(({ id }) => id),
        targetProgress: 'new_targets_without_inherited_evidence',
      });
      return {
        ...roadmap,
        concepts: [...roadmap.concepts, cloneConcept(operation.concept)],
        targets: [...roadmap.targets, ...targets],
      };
    }
    case 'remove_concept': {
      const concept = findConcept(roadmap, operation.conceptId);
      const targets = roadmap.targets.filter(({ conceptId }) => conceptId === concept.id);
      const withoutConcept = roadmap.concepts
        .filter(({ id }) => id !== concept.id)
        .map((entry) => ({ ...entry, prerequisiteIds: entry.prerequisiteIds.filter((id) => id !== concept.id) }));
      const performances = roadmap.performances.map((entry) => ({
        ...entry,
        conceptIds: entry.conceptIds.filter((id) => id !== concept.id),
      }));
      effects.push({
        type: 'concept_archived',
        conceptId: concept.id,
        targetIds: targets.map(({ id }) => id),
        evidencePreserved: true,
        historicalMilestonesAndAccessesPreserved: true,
        removedReferences: referenceRewrites(roadmap, new Set([concept.id]), []),
      });
      const archived = archiveConcept({ ...roadmap, concepts: withoutConcept, performances }, concept, targets, now);
      return {
        ...archived,
        targets: roadmap.targets.filter(({ conceptId }) => conceptId !== concept.id),
        archivedTargets: [
          ...(roadmap.archivedTargets ?? []),
          ...targets.map((target) => ({ target: cloneTarget(target), archivedAt: now })),
        ],
      };
    }
    case 'add_prerequisite': {
      const concept = findConcept(roadmap, operation.conceptId);
      if (concept.prerequisiteIds.includes(operation.prerequisiteId)) {
        failPatch('patch_operation_failed', 'The prerequisite is already present.', [
          conceptLocation(concept.id, roadmap.concepts.indexOf(concept)),
          conceptLocation(operation.prerequisiteId, roadmap.concepts.findIndex(({ id }) => id === operation.prerequisiteId)),
        ]);
      }
      effects.push({ type: 'prerequisite_changed', action: 'added', conceptId: concept.id, prerequisiteId: operation.prerequisiteId });
      return {
        ...roadmap,
        concepts: roadmap.concepts.map((entry) => entry.id === concept.id
          ? { ...entry, prerequisiteIds: [...entry.prerequisiteIds, operation.prerequisiteId] }
          : entry),
      };
    }
    case 'remove_prerequisite': {
      const concept = findConcept(roadmap, operation.conceptId);
      if (!concept.prerequisiteIds.includes(operation.prerequisiteId)) {
        failPatch('patch_operation_failed', 'The prerequisite is not present.', [
          conceptLocation(concept.id, roadmap.concepts.indexOf(concept)),
          conceptLocation(operation.prerequisiteId, roadmap.concepts.findIndex(({ id }) => id === operation.prerequisiteId)),
        ]);
      }
      effects.push({ type: 'prerequisite_changed', action: 'removed', conceptId: concept.id, prerequisiteId: operation.prerequisiteId });
      return {
        ...roadmap,
        concepts: roadmap.concepts.map((entry) => entry.id === concept.id
          ? { ...entry, prerequisiteIds: entry.prerequisiteIds.filter((id) => id !== operation.prerequisiteId) }
          : entry),
      };
    }
    case 'split_concept': {
      const source = findConcept(roadmap, operation.conceptId);
      if (operation.concepts.length < 2) {
        failPatch('patch_operation_failed', 'A split must produce at least two concepts.', [conceptLocation(source.id, roadmap.concepts.indexOf(source))]);
      }
      const sourceTargets = roadmap.targets.filter(({ conceptId }) => conceptId === source.id);
      const assignmentByTarget = new Map<string, string>();
      const newConceptIds = new Set<string>();
      for (const concept of operation.concepts) {
        ensureConceptIdAvailable(roadmap, concept.id);
        if (concept.id === source.id || newConceptIds.has(concept.id)) {
          failPatch('patch_operation_failed', `Concept ID ${concept.id} is not unique in the split.`, [conceptLocation(concept.id, -1)]);
        }
        newConceptIds.add(concept.id);
      }
      for (const assignment of operation.targetAssignments) {
        if (!sourceTargets.some(({ id }) => id === assignment.targetId) || assignmentByTarget.has(assignment.targetId)) {
          failPatch('patch_operation_failed', `Target ${assignment.targetId} is not assigned exactly once from the split source.`, [targetLocation(assignment.targetId, -1)]);
        }
        if (!newConceptIds.has(assignment.conceptId)) {
          failPatch('patch_operation_failed', `Target ${assignment.targetId} is assigned to a concept outside the split.`, [targetLocation(assignment.targetId, -1)]);
        }
        assignmentByTarget.set(assignment.targetId, assignment.conceptId);
      }
      if (assignmentByTarget.size !== sourceTargets.length) {
        const missingTarget = sourceTargets.find(({ id }) => !assignmentByTarget.has(id));
        failPatch('patch_operation_failed', 'Every target from the split source must be transferred exactly once.', [
          targetLocation(missingTarget?.id, missingTarget === undefined ? -1 : roadmap.targets.indexOf(missingTarget)),
        ]);
      }
      const replaced = replaceReferences(roadmap, new Set([source.id]), operation.concepts.map(({ id }) => id));
      const concepts = replaced.concepts
        .filter(({ id }) => id !== source.id)
        .concat(operation.concepts.map((concept) => ({
          ...cloneConcept(concept),
          prerequisiteIds: [...new Set([...concept.prerequisiteIds.filter((id) => id !== source.id), ...source.prerequisiteIds])],
        })));
      const targets = roadmap.targets.map((target) => {
        const assignedConceptId = assignmentByTarget.get(target.id);
        return assignedConceptId === undefined ? target : { ...target, conceptId: assignedConceptId };
      });
      effects.push({
        type: 'concept_archived',
        conceptId: source.id,
        targetIds: sourceTargets.map(({ id }) => id),
        evidencePreserved: true,
        historicalMilestonesAndAccessesPreserved: true,
        removedReferences: [],
      });
      effects.push({
        type: 'concepts_split',
        sourceConceptId: source.id,
        newConceptIds: operation.concepts.map(({ id }) => id),
        targetIds: sourceTargets.map(({ id }) => id),
        targetAssignments: operation.targetAssignments.map((assignment) => ({ ...assignment })),
        targetProgress: 'derived_from_transferred_targets',
        rewrittenReferences: referenceRewrites(
          roadmap,
          new Set([source.id]),
          operation.concepts.map(({ id }) => id),
        ),
      });
      const archived = archiveConcept({ ...roadmap, concepts, targets, performances: replaced.performances }, source, sourceTargets, now);
      return archived;
    }
    case 'merge_concepts': {
      if (operation.conceptIds.length < 2 || new Set(operation.conceptIds).size !== operation.conceptIds.length) {
        failPatch('patch_operation_failed', 'A merge must name at least two distinct concepts.', [rootLocation()]);
      }
      const sourceConcepts = operation.conceptIds.map((id) => findConcept(roadmap, id));
      ensureConceptIdAvailable(roadmap, operation.concept.id);
      if (operation.conceptIds.includes(operation.concept.id)) {
        failPatch('patch_operation_failed', 'The merged concept must have a new ID.', [conceptLocation(operation.concept.id, -1)]);
      }
      const sourceSet = new Set(operation.conceptIds);
      const sourceTargets = roadmap.targets.filter(({ conceptId }) => sourceSet.has(conceptId));
      const inheritedPrerequisites = sourceConcepts.flatMap(({ prerequisiteIds }) => prerequisiteIds).filter((id) => !sourceSet.has(id));
      const mergedConcept = {
        ...cloneConcept(operation.concept),
        prerequisiteIds: [...new Set([...operation.concept.prerequisiteIds.filter((id) => !sourceSet.has(id)), ...inheritedPrerequisites])],
      };
      const replaced = replaceReferences(roadmap, sourceSet, [mergedConcept.id]);
      const concepts = replaced.concepts
        .filter(({ id }) => !sourceSet.has(id))
        .concat(mergedConcept);
      const targets = roadmap.targets.map((target) => sourceSet.has(target.conceptId)
        ? { ...target, conceptId: mergedConcept.id }
        : target);
      for (const source of sourceConcepts) {
        effects.push({
          type: 'concept_archived',
          conceptId: source.id,
          targetIds: sourceTargets.filter(({ conceptId }) => conceptId === source.id).map(({ id }) => id),
          evidencePreserved: true,
          historicalMilestonesAndAccessesPreserved: true,
          removedReferences: [],
        });
      }
      effects.push({
        type: 'concepts_merged',
        sourceConceptIds: [...operation.conceptIds],
        mergedConceptId: mergedConcept.id,
        targetIds: sourceTargets.map(({ id }) => id),
        targetProgress: 'derived_from_transferred_targets',
        rewrittenReferences: referenceRewrites(roadmap, sourceSet, [mergedConcept.id]),
      });
      let archived: RoadmapProposal = { ...roadmap, concepts, targets, performances: replaced.performances };
      for (const source of sourceConcepts) {
        archived = archiveConcept(archived, source, sourceTargets.filter(({ conceptId }) => conceptId === source.id), now);
      }
      return archived;
    }
    case 'update_target': {
      const targetIndex = roadmap.targets.findIndex(({ id }) => id === operation.targetId);
      const current = roadmap.targets[targetIndex];
      if (current === undefined) {
        failPatch('patch_operation_failed', `Target ${operation.targetId} does not exist.`, [targetLocation(operation.targetId, -1)]);
      }
      if (operation.change.kind === 'same_objective') {
        const revision = nextTargetRevision(current.revision);
        const revised = {
          ...current,
          statement: operation.change.statement,
          requiredLevel: operation.change.requiredLevel,
          revision,
        };
        const previousRevisionHistory = roadmap.targetRevisionHistory ?? [];
        effects.push({
          type: 'target_revision_created',
          targetId: current.id,
          previousRevision: current.revision,
          currentRevision: revision,
          requiresReconfirmation: true,
          historicalEvidencePreserved: true,
        });
        return {
          ...roadmap,
          targets: roadmap.targets.map((target, index) => index === targetIndex ? revised : target),
          targetRevisionHistory: [
            ...previousRevisionHistory,
            { target: cloneTarget(current), supersededAt: now, supersededByRevision: revision },
          ],
        };
      }
      const replacement = { ...operation.change.target, conceptId: current.conceptId };
      ensureTargetIdAvailable(roadmap, replacement.id);
      effects.push({
        type: 'target_replaced',
        oldTargetId: current.id,
        newTargetId: replacement.id,
        archivedAt: now,
        inheritedEvidence: false,
      });
      return {
        ...roadmap,
        targets: [...roadmap.targets.filter((target) => target.id !== current.id), replacement],
        archivedTargets: [
          ...(roadmap.archivedTargets ?? []),
          { target: cloneTarget(current), archivedAt: now },
        ],
      };
    }
    case 'upsert_performance': {
      const index = roadmap.performances.findIndex(({ id }) => id === operation.performance.id);
      const previous = roadmap.performances[index];
      effects.push({
        type: 'performance_changed',
        action: previous === undefined ? 'added' : 'updated',
        performanceId: operation.performance.id,
        ...(previous === undefined ? {} : { previous: clonePerformance(previous) }),
        current: clonePerformance(operation.performance),
      });
      return {
        ...roadmap,
        performances: previous === undefined
          ? [...roadmap.performances, clonePerformance(operation.performance)]
          : roadmap.performances.map((entry, itemIndex) => itemIndex === index ? clonePerformance(operation.performance) : entry),
      };
    }
    case 'remove_performance': {
      const index = roadmap.performances.findIndex(({ id }) => id === operation.performanceId);
      const previous = roadmap.performances[index];
      if (previous === undefined) {
        failPatch('patch_operation_failed', `Performance ${operation.performanceId} does not exist.`, [performanceLocation(operation.performanceId, -1)]);
      }
      effects.push({ type: 'performance_changed', action: 'removed', performanceId: previous.id, previous: clonePerformance(previous) });
      return { ...roadmap, performances: roadmap.performances.filter(({ id }) => id !== previous.id) };
    }
  }
}

function nextTargetRevision(revision: string): string {
  const match = /^(.*?)(\d+)$/.exec(revision);
  if (match !== null) return `${match[1]}${BigInt(match[2] ?? '0') + 1n}`;
  return `${revision}#2`;
}

function nextRoadmapVersion(version: string): string {
  const match = /^(.*?)(\d+)$/.exec(version);
  if (match !== null) return `${match[1]}${BigInt(match[2] ?? '0') + 1n}`;
  return `${version}-v2`;
}

function failedPatchResult(fault: PatchFault): RoadmapPatchResult {
  const validation = validationResult(null, [issue(fault.code, 'patch', 'blocking', fault.message, fault.affected)]);
  return { status: 'blocked', committable: false, proposal: null, validation, effects: [] };
}

export function calculateRoadmapPatch(input: CalculateRoadmapPatchInput): RoadmapPatchResult {
  if (!Number.isFinite(input.now.getTime())) {
    return failedPatchResult({ code: 'invalid_patch_time', message: 'A valid explicit patch time is required.', affected: [rootLocation()] });
  }
  if (input.operations.length === 0) {
    return failedPatchResult({ code: 'empty_patch', message: 'A roadmap patch must contain at least one operation.', affected: [rootLocation()] });
  }

  const archivedAt = input.now.toISOString();
  let candidate = cloneProposal(input.roadmap);
  const effects: RoadmapPatchEffect[] = [];
  try {
    for (const operation of input.operations) candidate = applyOperation(candidate, operation, archivedAt, effects);
  } catch (fault) {
    if (fault instanceof RoadmapPatchFault) return failedPatchResult(fault);
    throw fault;
  }

  candidate = { ...candidate, version: nextRoadmapVersion(input.roadmap.version) };
  const validation = validateRoadmap(candidate, { codeRefFacts: input.codeRefFacts });
  const proposal = validation.proposal;
  return {
    status: validation.status,
    committable: validation.usable,
    proposal,
    validation,
    effects,
  };
}

export interface CodeLinkedRenewal {
  readonly proposal: RoadmapProposal;
  readonly effects: readonly RoadmapPatchEffect[];
}

/**
 * «Aggiorna» moved the project to a new copy of its repository: every target of a concept citing code gets the next revision to
 * reconfirm, with the same statement and level, even when its references are identical, moved or renamed; general targets stay as they
 * are. The superseded revisions join the history like a `same_objective` patch, so evidence stays bound to the revision it was collected
 * on. No validation of the code references: changed or deleted references are the comparison between copies, not a reason to keep the
 * old revision.
 */
export function renewCodeLinkedTargets(input: { readonly roadmap: RoadmapProposal; readonly now: Date; readonly retainedTargetIds?: readonly string[] }): CodeLinkedRenewal {
  const codeLinked = new Set(input.roadmap.concepts.filter(({ codeRefs }) => (codeRefs?.length ?? 0) > 0).map(({ id }) => id));
  const retained = new Set(input.retainedTargetIds);
  const linked = (target: RoadmapTarget) => codeLinked.has(target.conceptId) || retained.has(target.id);
  if (!input.roadmap.targets.some(linked)) return { proposal: input.roadmap, effects: [] };
  const supersededAt = input.now.toISOString();
  const candidate = cloneProposal(input.roadmap);
  const effects: RoadmapPatchEffect[] = [];
  const superseded: RoadmapTargetRevision[] = [];
  const targets = candidate.targets.map((target) => {
    if (!linked(target)) return target;
    const revision = nextTargetRevision(target.revision);
    effects.push({
      type: 'target_revision_created',
      targetId: target.id,
      previousRevision: target.revision,
      currentRevision: revision,
      requiresReconfirmation: true,
      historicalEvidencePreserved: true,
    });
    superseded.push({ target: cloneTarget(target), supersededAt, supersededByRevision: revision });
    return { ...target, revision };
  });
  return {
    proposal: {
      ...candidate,
      version: nextRoadmapVersion(input.roadmap.version),
      targets,
      targetRevisionHistory: [...(candidate.targetRevisionHistory ?? []), ...superseded],
    },
    effects,
  };
}

import type { PoolClient } from 'pg';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { CodeRefSchema, RoadmapPatchOutputSchema, type ProjectSnapshot, type RepositoryReferenceChange } from '@mentat/contract';
import { calculateRoadmapPatch, validateRoadmap, type RoadmapPatchOperation, type RoadmapPatchResult, type RoadmapProposal, type RoadmapValidationResult } from '@mentat/engine';
import type { RepositoryReader } from '@mentat/db';

export const refreshRepositoryReferencesTool = {
  name: 'refresh_repository_references',
  description: 'Supply verified replacement references for exactly the affected concepts. If removal makes objectives obsolete, include explicit roadmap patch operations for learner approval.',
  parameters: Type.Object({
    references: Type.Array(Type.Object({ conceptId: Type.String({ minLength: 1 }), codeRefs: Type.Array(CodeRefSchema) }, { additionalProperties: false })),
    // An empty list is «no patch», like an absent one: the patch tool's `minItems: 1` would refuse the whole refresh (G20).
    operations: Type.Optional(Type.Array(RoadmapPatchOutputSchema.properties.operations.items)),
  }, { additionalProperties: false }),
};
export interface RepositoryRefreshContext {
  snapshotId: string;
  commandId: string;
  affectedConcepts: { conceptId: string; references: RepositoryReferenceChange[] }[];
}
export interface CheckedRepositoryRefresh {
  refreshed: RoadmapProposal;
  patch?: { operations: readonly RoadmapPatchOperation[]; result: RoadmapPatchResult };
}

export async function checkRepositoryReferenceRefresh(input: unknown, options: {
  roadmap: RoadmapProposal;
  refresh: RepositoryRefreshContext;
  repository: RepositoryReader;
  createdAt: Date;
}): Promise<RoadmapValidationResult & { referenceRefresh?: CheckedRepositoryRefresh }> {
  const invalid = (message: string): RoadmapValidationResult => ({
    status: 'blocked', usable: false, proposal: null, issues: [{ code: 'invalid_reference_refresh', control: 'code_refs', severity: 'blocking', message, affected: [{ kind: 'roadmap' }] }],
  });
  if (!Value.Check(refreshRepositoryReferencesTool.parameters, input)) return invalid('Send references for each affected concept and optional explicit patch operations.');
  const replacementFacts = await options.repository.referenceFacts(input.references.map(({ conceptId, codeRefs }) => ({ id: conceptId, codeRefs })));
  if (replacementFacts.some(({ validation }) => validation.status !== 'valid')) {
    return invalid('Some replacement references are missing or out of range in the current copy. Read the new copy and correct them.');
  }
  const replacements = new Map(input.references.map((entry) => [entry.conceptId, entry.codeRefs]));
  if (input.references.length !== options.refresh.affectedConcepts.length || replacements.size !== input.references.length
    || options.refresh.affectedConcepts.some(({ conceptId }) => !replacements.has(conceptId))) {
    return invalid('Supply replacement references for exactly the affected concept IDs.');
  }
  const targets = new Map(options.roadmap.targets.map(({ id, conceptId }) => [id, conceptId]));
  const patchConcepts = new Set(input.operations?.flatMap((operation) => {
    if (operation.type === 'remove_concept' || operation.type === 'split_concept') return [operation.conceptId];
    if (operation.type === 'merge_concepts') return operation.conceptIds;
    if (operation.type === 'update_target') return [targets.get(operation.targetId)];
    return [];
  }));
  if (options.refresh.affectedConcepts.some(({ conceptId, references }) => references.some(({ status }) => status === 'changed')
    && replacements.get(conceptId)?.length === 0 && !patchConcepts.has(conceptId))) {
    return invalid('Provide a verified replacement for changed code, or propose a patch if the objective no longer makes sense.');
  }
  const concepts = options.roadmap.concepts.map((concept) => {
    const additional = replacements.get(concept.id);
    if (!additional?.length) return concept;
    const unique = new Map([...concept.codeRefs ?? [], ...additional].map((ref) => [JSON.stringify([ref.path, ref.startLine, ref.endLine]), ref]));
    return { ...concept, codeRefs: [...unique.values()] };
  });
  const refreshed = { ...options.roadmap, concepts };
  const facts = await options.repository.referenceFacts(concepts);
  const checked = validateRoadmap(refreshed, { codeRefFacts: facts });
  if (!checked.usable) return checked;
  // No operations (absent or an empty list) is no patch: the verified references are the whole refresh.
  if (!input.operations?.length) return { ...checked, referenceRefresh: { refreshed } };
  const newConcepts = input.operations.flatMap((operation) => operation.type === 'split_concept' ? operation.concepts
    : operation.type === 'add_concept' || operation.type === 'merge_concepts' ? [operation.concept] : []);
  const patch = calculateRoadmapPatch({
    roadmap: refreshed, operations: input.operations, now: options.createdAt,
    codeRefFacts: [...facts, ...await options.repository.referenceFacts(newConcepts)],
  });
  if (!patch.committable) return patch.validation;
  return { ...checked, referenceRefresh: { refreshed, patch: { operations: input.operations, result: patch } } };
}

export async function persistRepositoryReferenceRefresh(client: PoolClient, input: {
  projectId: string; workId: string; snapshot: ProjectSnapshot; now: Date; checked: CheckedRepositoryRefresh;
}): Promise<void> {
  const { projectId, workId, snapshot, now, checked } = input;
  if (JSON.stringify(snapshot.roadmap?.proposal?.concepts) !== JSON.stringify(checked.refreshed.concepts)) {
    await client.query(`UPDATE project_roadmaps SET version=version+1, proposal=jsonb_set(proposal, '{concepts}', $2::jsonb) WHERE project_id=$1`,
      [projectId, JSON.stringify(checked.refreshed.concepts)]);
  }
  const patch = checked.patch;
  if (!patch) return;
  const previous = snapshot.roadmapPatch;
  // Propose against the version with verified references, not against the old copy or the preview itself.
  await client.query(`INSERT INTO roadmap_patch_proposals
    (work_id, project_id, version, base_version, previous_work_id, request, status, created_at, completed_at, operations, effects, preview, issues)
    SELECT $1,$2,$3,version,$4,$5,'proposed',$6,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10::jsonb
    FROM project_roadmaps WHERE project_id=$2`,
  [workId, projectId, (previous?.version ?? 0) + 1, previous?.workId ?? null, 'Rivedi gli obiettivi interessati dal nuovo codice.', now,
    JSON.stringify(patch.operations), JSON.stringify(patch.result.effects), JSON.stringify(patch.result.proposal), JSON.stringify(patch.result.validation.issues)]);
}

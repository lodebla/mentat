import { describe, expect, it } from 'vitest';
import {
  calculateLearningState,
  calculateRoadmapPatch,
  performanceConcepts,
  layoutRoadmapMap,
  importRepositoryContent,
  validateRepositoryCodeRef,
  validateRoadmap,
} from './index.js';
import type {
  LearningState,
  RoadmapPatchOperation,
  RoadmapProposal,
  RoadmapProposalTarget,
} from './index.js';

const target = (id: string, conceptId = 'c'): RoadmapProposalTarget => ({
  id,
  conceptId,
  statement: `Demonstrate ${id}`,
  revision: 'r1',
  requiredLevel: 2,
});

const concept = (id: string, overrides: Partial<RoadmapProposal['concepts'][number]> = {}) => ({
  id,
  title: `Concept ${id}`,
  estimatedMinutes: 30,
  prerequisiteIds: [],
  ...overrides,
});

const performance = (id: string, conceptIds: readonly string[]) => ({
  id,
  description: `Can perform ${id}`,
  conceptIds,
});

const proposal = (overrides: Partial<RoadmapProposal> = {}): RoadmapProposal => ({
  version: 'roadmap-v1',
  concepts: [concept('c')],
  targets: [target('t1'), target('t2'), target('t3')],
  performances: [performance('p', ['c'])],
  ...overrides,
});

const now = new Date('2026-11-12T12:00:00.000Z');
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

function calculatePatch(
  roadmap: RoadmapProposal,
  operations: readonly RoadmapPatchOperation[],
  at = now,
) {
  return calculateRoadmapPatch({ roadmap, operations, now: at });
}
describe('performanceConcepts', () => {
  it('orders distinct direct and indirect prerequisites before their dependents', () => {
    const roadmap = proposal({
      concepts: [
        concept('d', { prerequisiteIds: ['b', 'c', 'a'] }),
        concept('c', { prerequisiteIds: ['a'] }),
        concept('b', { prerequisiteIds: ['a'] }),
        concept('a'),
      ],
      performances: [performance('p', ['d', 'c'])],
    });
    expect(performanceConcepts(roadmap, roadmap.performances[0]!)).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('map simplification', () => {
  it('does not change the complete graph or its learning projection', () => {
    const roadmap = proposal({
      concepts: [concept('a'), concept('b', { prerequisiteIds: ['a'] }), concept('c', { prerequisiteIds: ['a', 'b'] })],
      targets: [target('ta', 'a'), target('tb', 'b'), target('tc', 'c')],
      performances: [performance('p', ['c'])],
    });
    const input = {
      roadmap, state: emptyState,
      facts: { evidence: [], validityEvents: [], pretestOrientations: [] },
      parameters: { engineVersion: 'engine-v1', policyVersion: 'policy-v1', progressRuleVersion: 'progress-v1', availabilityRuleVersion: 'availability-v1', recommendedTargetCount: { minimum: 3, maximum: 7 } },
      now,
    };
    const before = calculateLearningState(input);
    const map = layoutRoadmapMap(roadmap.concepts);
    expect(map.edges).toContainEqual({ from: 'a', to: 'c', hidden: true });
    expect(roadmap.concepts[2]?.prerequisiteIds).toEqual(['a', 'b']);
    expect(calculateLearningState(input)).toEqual(before);
  });
});


describe('validateRoadmap', () => {
  it('accepts complete structures and retains every explicit pedagogical edge', () => {
    const input = proposal({
      concepts: [
        concept('a'),
        concept('b', { prerequisiteIds: ['a'] }),
        concept('c', { prerequisiteIds: ['a', 'b'] }),
      ],
      targets: [
        target('ta1', 'a'), target('ta2', 'a'), target('ta3', 'a'),
        target('tb1', 'b'), target('tb2', 'b'), target('tb3', 'b'),
        target('tc1', 'c'), target('tc2', 'c'), target('tc3', 'c'),
      ],
      performances: [performance('p', ['c'])],
    });

    const result = validateRoadmap(input);

    expect(result.status).toBe('usable');
    expect(result.proposal?.concepts.find(({ id }) => id === 'c')?.prerequisiteIds).toEqual(['a', 'b']);
  });

  it('reports missing required fields and blocked graph and identity violations', () => {
    const missingField = validateRoadmap({
      version: 'roadmap-v1',
      concepts: [{ id: 'a', title: '', estimatedMinutes: 30, prerequisiteIds: [] }],
      targets: [],
      performances: [],
    });
    expect(missingField.status).toBe('blocked');
    expect(missingField.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'required_field_missing', control: 'format' }),
    ]));

    const structural = validateRoadmap({
      version: 'roadmap-v1',
      concepts: [
        concept('a', { prerequisiteIds: ['missing', 'b'] }),
        concept('a', { title: 'Second A', prerequisiteIds: ['b'] }),
        concept('b', { prerequisiteIds: ['a'] }),
      ],
      targets: [
        { id: 'shared', conceptId: 'a', statement: 'One', revision: 'r1', requiredLevel: 2 },
        { id: 'shared', conceptId: 'b', statement: 'Two', revision: 'r1', requiredLevel: 2 },
      ],
      performances: [{ id: 'p', description: 'Do it', conceptIds: ['unknown'] }],
    });
    const codes = structural.issues.map(({ code }) => code);

    expect(structural.status).toBe('blocked');
    expect(codes).toEqual(expect.arrayContaining([
      'duplicate_concept_id',
      'duplicate_target_id',
      'unknown_prerequisite',
      'cycle',
      'target_shared_between_concepts',
      'unknown_performance_concept',
    ]));
    expect(structural.issues.every(({ control, affected }) => control.length > 0 && affected.length > 0)).toBe(true);
  });

  it('blocks required levels other than 2 or 3', () => {
    const result = validateRoadmap(proposal({
      targets: [{ ...target('invalid'), requiredLevel: 1 as 2 }],
    }));

    expect(result.status).toBe('blocked');
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'invalid_required_level', severity: 'blocking' }),
    ]));
  });

  it('blocks a zero-target node while leaving nonzero out-of-range counts as warnings', () => {
    const result = validateRoadmap(proposal({
      concepts: [concept('empty'), concept('small')],
      targets: [target('one', 'small'), target('two', 'small')],
      performances: [performance('p', ['small'])],
    }));

    expect(result.status).toBe('blocked');
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'zero_targets', severity: 'blocking', affected: [{ kind: 'concept', id: 'empty', index: 0 }] }),
      expect.objectContaining({ code: 'target_count_outside_recommended_range', severity: 'warning' }),
    ]));
  });

  it('warns above seven targets without blocking the proposal', () => {
    const result = validateRoadmap(proposal({
      targets: Array.from({ length: 8 }, (_, index) => target(`t${index + 1}`)),
    }));

    expect(result.status).toBe('usable_with_warnings');
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'target_count_outside_recommended_range', severity: 'warning' }),
    ]));
  });

  it('warns on unused concepts, uncovered performances, normalized duplicate titles and duration outliers', () => {
    const result = validateRoadmap(proposal({
      concepts: [
        concept('a', { title: '  CÁCHING  ', estimatedMinutes: 0 }),
        concept('b', { title: 'caching', estimatedMinutes: 46 }),
        concept('unused', { title: 'Unrelated', estimatedMinutes: 30 }),
      ],
      targets: [target('ta', 'a'), target('tb', 'b'), target('tu', 'unused')],
      performances: [performance('covered', ['a']), performance('uncovered', [])],
    }));

    expect(result.status).toBe('usable_with_warnings');
    expect(result.issues.map(({ code }) => code)).toEqual(expect.arrayContaining([
      'duplicate_normalized_title',
      'duration_outside_recommended_range',
      'unused_concept',
      'performance_without_required_concepts',
    ]));
    expect(result.issues.find(({ code }) => code === 'performance_without_required_concepts')?.affected)
      .toContainEqual({ kind: 'performance', id: 'uncovered', index: 1 });
  });

  it('counts prerequisite ancestors as contributing to a performance', () => {
    const result = validateRoadmap(proposal({
      concepts: [concept('base'), concept('advanced', { prerequisiteIds: ['base'] })],
      targets: [target('base-target', 'base'), target('advanced-target', 'advanced')],
      performances: [performance('p', ['advanced'])],
    }));

    expect(result.issues.filter(({ code }) => code === 'unused_concept')).toEqual([]);
  });

  it('only retains CodeRefs verified by Repository and reports missing or invalid facts', () => {
    const pathBytes = new TextEncoder().encode('src/main.ts');
    const snapshot = importRepositoryContent([
      { path: pathBytes, kind: 'file', bytes: new TextEncoder().encode('one\ntwo\n') },
    ]);
    const validReference = { path: 'src/main.ts', startLine: 1, endLine: 1 };
    const missingReference = { path: 'src/missing.ts' };
    const invalidReference = { path: 'src/main.ts', startLine: 4 };
    const result = validateRoadmap(proposal({
      concepts: [concept('c', { codeRefs: [validReference, missingReference, invalidReference] })],
    }), {
      codeRefFacts: [
        { conceptId: 'c', validation: validateRepositoryCodeRef(snapshot, validReference) },
        { conceptId: 'c', validation: validateRepositoryCodeRef(snapshot, missingReference) },
        { conceptId: 'c', validation: validateRepositoryCodeRef(snapshot, invalidReference) },
      ],
    });

    expect(result.proposal?.concepts[0]?.codeRefs).toEqual([validReference]);
    expect(result.issues.map(({ code }) => code)).toEqual(['invalid_code_reference', 'invalid_code_reference']);
  });

  it('removes and reports references without reading a repository when no verification fact is supplied', () => {
    const reference = { path: 'src/main.ts' };
    const result = validateRoadmap(proposal({ concepts: [concept('c', { codeRefs: [reference] })] }));

    expect(result.proposal?.concepts[0]?.codeRefs).toEqual([]);
    expect(result.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'unverified_code_reference', severity: 'warning' }),
    ]));
  });

  it('does not mutate the proposal supplied for validation', () => {
    const input = proposal({ concepts: [concept('c', { codeRefs: [{ path: 'missing.ts' }] })] });
    const before = structuredClone(input);

    validateRoadmap(input);

    expect(input).toEqual(before);
  });
});

describe('calculateLearningState with a zero-target concept', () => {
  it('blocks the structure and never learns the node from an empty target set', () => {
    const result = calculateLearningState({
      roadmap: { version: 'roadmap-v1', concepts: [{ id: 'empty', prerequisiteIds: [] }], targets: [] },
      state: emptyState,
      facts: { evidence: [], validityEvents: [], pretestOrientations: [] },
      parameters: {
        engineVersion: 'engine-v1',
        policyVersion: 'policy-v1',
        progressRuleVersion: 'progress-v1',
        availabilityRuleVersion: 'availability-v1',
        recommendedTargetCount: { minimum: 3, maximum: 7 },
      },
      now,
    });

    expect(result.structure.blockers).toEqual([expect.objectContaining({ code: 'zero_targets', conceptId: 'empty' })]);
    expect(result.projections.concepts[0]?.progress).toBe('unseen');
    expect(result.concessions.conceptLearned).toEqual([]);
  });
});

describe('calculateRoadmapPatch', () => {
  it('applies dependent add/remove operations as one result and validates only the resulting structure', () => {
    const initial = proposal();
    const operations: RoadmapPatchOperation[] = [
      {
        type: 'add_concept',
        concept: concept('new'),
        targets: [{ id: 'new-target', statement: 'Explain new', revision: 'r1', requiredLevel: 2 }],
      },
      { type: 'add_prerequisite', conceptId: 'c', prerequisiteId: 'new' },
      { type: 'remove_prerequisite', conceptId: 'c', prerequisiteId: 'new' },
      { type: 'remove_concept', conceptId: 'new' },
    ];

    const result = calculatePatch(initial, operations);

    expect(result.status).toBe('usable');
    expect(result.proposal?.concepts.map(({ id }) => id)).toEqual(['c']);
    expect(result.proposal?.archivedTargets?.map(({ target: archived }) => archived.id)).toEqual(['new-target']);
    expect(result.effects.map(({ type }) => type)).toEqual([
      'concept_added', 'prerequisite_changed', 'prerequisite_changed', 'concept_archived',
    ]);
    expect(result.committable).toBe(true);
    expect(initial.concepts).toHaveLength(1);
    expect(initial.targets).toHaveLength(3);
  });

  it('splits a concept while preserving target IDs and deriving new-node progress from transferred targets', () => {
    const initial = proposal({
      concepts: [concept('base'), concept('source', { prerequisiteIds: ['base'] }), concept('next', { prerequisiteIds: ['source'] })],
      targets: [
        target('base-1', 'base'), target('base-2', 'base'), target('base-3', 'base'),
        target('t1', 'source'), target('t2', 'source'), target('t3', 'source'), target('next-target', 'next'),
      ],
      performances: [performance('p', ['source', 'next'])],
    });
    const result = calculatePatch(initial, [{
      type: 'split_concept',
      conceptId: 'source',
      concepts: [concept('part-a'), concept('part-b')],
      targetAssignments: [
        { targetId: 't1', conceptId: 'part-a' },
        { targetId: 't2', conceptId: 'part-a' },
        { targetId: 't3', conceptId: 'part-b' },
      ],
    }]);

    expect(result.validation.issues.filter(({ severity }) => severity === 'blocking')).toEqual([]);
    expect(result.status).toBe('usable_with_warnings');
    expect(result.proposal?.targets.map(({ id, conceptId }) => [id, conceptId])).toEqual([
      ['base-1', 'base'], ['base-2', 'base'], ['base-3', 'base'],
      ['t1', 'part-a'], ['t2', 'part-a'], ['t3', 'part-b'], ['next-target', 'next'],
    ]);
    expect(result.proposal?.concepts.find(({ id }) => id === 'part-a')?.prerequisiteIds).toEqual(['base']);
    expect(result.proposal?.concepts.find(({ id }) => id === 'next')?.prerequisiteIds).toEqual(['part-a', 'part-b']);
    expect(result.proposal?.performances[0]?.conceptIds).toEqual(['part-a', 'part-b', 'next']);
    expect(result.effects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'concepts_split',
        targetIds: ['t1', 't2', 't3'],
        targetProgress: 'derived_from_transferred_targets',
        rewrittenReferences: expect.arrayContaining([
          { owner: { kind: 'concept', id: 'next' }, replacedConceptId: 'source', replacementConceptIds: ['part-a', 'part-b'] },
          { owner: { kind: 'performance', id: 'p' }, replacedConceptId: 'source', replacementConceptIds: ['part-a', 'part-b'] },
        ]),
      }),
      expect.objectContaining({ type: 'concept_archived', conceptId: 'source', historicalMilestonesAndAccessesPreserved: true }),
    ]));
  });

  it('merges concepts while keeping target identities, transferred progress, and dependent links', () => {
    const initial = proposal({
      concepts: [concept('a'), concept('b'), concept('next', { prerequisiteIds: ['a', 'b'] })],
      targets: [target('ta', 'a'), target('tb', 'b'), target('tc', 'b'), target('next-target', 'next')],
      performances: [performance('p', ['a', 'b', 'next'])],
    });
    const result = calculatePatch(initial, [{
      type: 'merge_concepts',
      conceptIds: ['a', 'b'],
      concept: concept('merged'),
    }]);

    expect(result.validation.issues.filter(({ severity }) => severity === 'blocking')).toEqual([]);
    expect(result.status).toBe('usable_with_warnings');
    expect(result.proposal?.targets.map(({ id, conceptId }) => [id, conceptId])).toEqual([
      ['ta', 'merged'], ['tb', 'merged'], ['tc', 'merged'], ['next-target', 'next'],
    ]);
    expect(result.proposal?.concepts.find(({ id }) => id === 'next')?.prerequisiteIds).toEqual(['merged']);
    expect(result.proposal?.performances[0]?.conceptIds).toEqual(['merged', 'next']);
    expect(result.effects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'concepts_merged',
        sourceConceptIds: ['a', 'b'],
        targetIds: ['ta', 'tb', 'tc'],
        rewrittenReferences: expect.arrayContaining([
          { owner: { kind: 'concept', id: 'next' }, replacedConceptId: 'a', replacementConceptIds: ['merged'] },
          { owner: { kind: 'performance', id: 'p' }, replacedConceptId: 'b', replacementConceptIds: ['merged'] },
        ]),
      }),
    ]));
  });

  it('creates an immutable same-target revision requiring confirmation without erasing earlier evidence', () => {
    const result = calculatePatch(proposal(), [{
      type: 'update_target',
      targetId: 't1',
      change: { kind: 'same_objective', statement: 'Explain the revised wording', requiredLevel: 3 },
    }]);

    expect(result.status).toBe('usable');
    expect(result.proposal?.targets[0]).toMatchObject({ id: 't1', revision: 'r2', requiredLevel: 3 });
    expect(result.proposal?.targetRevisionHistory).toEqual([
      { target: target('t1'), supersededAt: now.toISOString(), supersededByRevision: 'r2' },
    ]);
    expect(result.effects).toEqual([
      expect.objectContaining({
        type: 'target_revision_created',
        targetId: 't1',
        requiresReconfirmation: true,
        historicalEvidencePreserved: true,
      }),
    ]);
  });

  it('gives a different objective a new target ID without inheriting evidence', () => {
    const result = calculatePatch(proposal(), [{
      type: 'update_target',
      targetId: 't1',
      change: {
        kind: 'new_objective',
        target: { id: 'new-target', statement: 'A genuinely different objective', revision: 'r1', requiredLevel: 2 },
      },
    }]);

    expect(result.proposal?.targets.map(({ id }) => id)).toEqual(['t2', 't3', 'new-target']);
    expect(result.proposal?.archivedTargets).toEqual([
      { target: target('t1'), archivedAt: now.toISOString() },
    ]);
    expect(result.effects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'target_replaced',
        oldTargetId: 't1',
        newTargetId: 'new-target',
        inheritedEvidence: false,
      }),
    ]));
  });

  it('archives a removed node and its targets while preserving historical evidence, milestones, and existing access', () => {
    const initial = proposal({
      concepts: [concept('c'), concept('remove-me', { prerequisiteIds: ['c'] })],
      targets: [target('t1'), target('t2'), target('t3'), target('old', 'remove-me')],
      performances: [performance('p', ['c', 'remove-me'])],
    });
    const result = calculatePatch(initial, [{ type: 'remove_concept', conceptId: 'remove-me' }]);

    expect(result.proposal?.concepts.map(({ id }) => id)).toEqual(['c']);
    expect(result.proposal?.targets.map(({ id }) => id)).toEqual(['t1', 't2', 't3']);
    expect(result.proposal?.performances[0]?.conceptIds).toEqual(['c']);
    expect(result.proposal?.archivedConcepts).toEqual([
      { concept: initial.concepts[1], targetIds: ['old'], archivedAt: now.toISOString() },
    ]);
    expect(result.proposal?.archivedTargets).toEqual([{ target: target('old', 'remove-me'), archivedAt: now.toISOString() }]);
    expect(result.effects).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'concept_archived',
        conceptId: 'remove-me',
        targetIds: ['old'],
        evidencePreserved: true,
        historicalMilestonesAndAccessesPreserved: true,
        removedReferences: [
          { owner: { kind: 'performance', id: 'p' }, replacedConceptId: 'remove-me', replacementConceptIds: [] },
        ],
      }),
    ]));
  });

  it('applies performance additions, edits, and removals in the same atomic result', () => {
    const updatedPerformance = { ...performance('p', ['c']), description: 'Carry out a changed outcome' };
    const result = calculatePatch(proposal(), [
      { type: 'upsert_performance', performance: performance('new-p', ['c']) },
      { type: 'upsert_performance', performance: updatedPerformance },
      { type: 'remove_performance', performanceId: 'new-p' },
    ]);

    expect(result.status).toBe('usable');
    expect(result.proposal?.performances).toEqual([updatedPerformance]);
    expect(result.effects.map((effect) => effect.type === 'performance_changed' ? effect.action : effect.type)).toEqual([
      'added', 'updated', 'removed',
    ]);
  });

  it('returns the whole candidate but does not mark it committable when combined operations leave a blocker', () => {
    const result = calculatePatch(proposal(), [{
      type: 'add_prerequisite',
      conceptId: 'c',
      prerequisiteId: 'c',
    }]);

    expect(result.status).toBe('blocked');
    expect(result.committable).toBe(false);
    expect(result.proposal?.concepts[0]?.prerequisiteIds).toEqual(['c']);
    expect(result.validation.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'cycle', severity: 'blocking' }),
    ]));
  });

  it('returns no partial candidate or effects when a patch operation cannot be applied', () => {
    const result = calculatePatch(proposal(), [
      {
        type: 'add_concept',
        concept: concept('temporary'),
        targets: [{ id: 'temporary-target', statement: 'Explain', revision: 'r1', requiredLevel: 2 }],
      },
      { type: 'remove_concept', conceptId: 'missing' },
    ]);

    expect(result.status).toBe('blocked');
    expect(result.committable).toBe(false);
    expect(result.proposal).toBeNull();
    expect(result.effects).toEqual([]);
    expect(result.validation.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'patch_operation_failed', severity: 'blocking' }),
    ]));
  });

  it('increments roadmap version once and leaves the input object untouched', () => {
    const initial = proposal();
    const before = structuredClone(initial);
    const result = calculatePatch(initial, [
      { type: 'upsert_performance', performance: performance('p', ['c']) },
      { type: 'upsert_performance', performance: performance('p', ['c']) },
    ]);

    expect(result.proposal?.version).toBe('roadmap-v2');
    expect(initial).toEqual(before);
  });
});

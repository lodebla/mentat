import { describe, expect, it } from 'vitest';
import { classifyPretest, pretestProbeTarget, pretestQuestionLimit, probeVerifiedConceptIds, selectPretestConcept } from './index.js';
import type { PretestOrientation, PretestResponseObservation, RoadmapStructure } from './index.js';

const roadmap: RoadmapStructure = {
  version: 'roadmap-v1',
  concepts: [
    { id: 'z-advanced', prerequisiteIds: ['m-middle', 'b-side'] },
    { id: 'm-middle', prerequisiteIds: ['r-root'] },
    { id: 'r-root', prerequisiteIds: [] },
    { id: 'b-side', prerequisiteIds: ['r-root'] },
    { id: 'q-root', prerequisiteIds: [] },
  ],
  targets: [
    { id: 'r-1', conceptId: 'r-root', revision: 'r1', requiredLevel: 2 },
    { id: 'r-2', conceptId: 'r-root', revision: 'r1', requiredLevel: 2 },
    { id: 'q-1', conceptId: 'q-root', revision: 'r1', requiredLevel: 2 },
    { id: 'm-1', conceptId: 'm-middle', revision: 'r1', requiredLevel: 2 },
    { id: 'b-1', conceptId: 'b-side', revision: 'r1', requiredLevel: 2 },
    { id: 'z-1', conceptId: 'z-advanced', revision: 'r1', requiredLevel: 2 },
  ],
};

describe('pretestProbeTarget', () => {
  it('asks a concept on its target with the highest required level; ties go to the last in roadmap order', () => {
    const probing: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [{ id: 'a', prerequisiteIds: [] }, { id: 'b', prerequisiteIds: [] }, { id: 'empty', prerequisiteIds: [] }],
      targets: [
        { id: 'a-3', conceptId: 'a', revision: 'r1', requiredLevel: 3 },
        { id: 'a-2', conceptId: 'a', revision: 'r1', requiredLevel: 2 },
        { id: 'b-1', conceptId: 'b', revision: 'r1', requiredLevel: 2 },
        { id: 'a-3-last', conceptId: 'a', revision: 'r1', requiredLevel: 3 },
        { id: 'b-0', conceptId: 'b', revision: 'r1', requiredLevel: 2 },
      ],
    };
    expect(pretestProbeTarget(probing, 'a')?.id).toBe('a-3-last');
    expect(pretestProbeTarget(probing, 'b')?.id).toBe('b-0');
    expect(pretestProbeTarget(probing, 'empty')).toBeNull();
    expect(pretestQuestionLimit(probing)).toBe(3);
  });

  it('bounds the pretest by its concepts with targets, never above fifteen', () => {
    expect(pretestQuestionLimit(roadmap)).toBe(5);
    const wide: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: Array.from({ length: 20 }, (_, index) => ({ id: `c${index}`, prerequisiteIds: [] })),
      targets: Array.from({ length: 20 }, (_, index) => ({ id: `t${index}`, conceptId: `c${index}`, revision: 'r1', requiredLevel: 2 as const })),
    };
    expect(pretestQuestionLimit(wide)).toBe(15);
    expect(pretestQuestionLimit({ ...wide, targets: wide.targets.slice(0, 1) })).toBe(1);
  });
});

describe('selectPretestConcept', () => {
  it('starts from the roots, breaking ties by roadmap order', () => {
    expect(selectPretestConcept(roadmap, [], [])).toBe('r-root');
    expect(selectPretestConcept(roadmap, ['r-root'], [])).toBe('q-root');
  });
  it('asks a child only after a target of each of its prerequisites passed in the run', () => {
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root'], [])).toBeNull();
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root'], ['r-2'])).toBe('m-middle');
    // r-root's probe is r-2 today; a pass on r-1, its probe when it was asked before a patch, is as good: the node was passed.
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root'], ['r-1'])).toBe('m-middle');
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root', 'm-middle'], ['r-2', 'm-1'])).toBe('b-side');
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root', 'm-middle', 'b-side'], ['r-2', 'm-1'])).toBeNull();
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root', 'm-middle', 'b-side'], ['r-2', 'm-1', 'b-1'])).toBe('z-advanced');
  });
  it('prefers fewer transitive ancestors over roadmap order', () => {
    expect(selectPretestConcept(roadmap, ['r-root', 'm-middle'], ['r-1', 'r-2', 'm-1', 'b-1'])).toBe('q-root');
  });
  it('a prerequisite that was not passed (partial, fail, «Non lo so», not yet evaluated) blocks its descendants', () => {
    // Only `pass` outcomes reach `passedTargetIds`: every other outcome leaves the prerequisite not passed.
    expect(selectPretestConcept(roadmap, ['r-root', 'q-root'], ['q-1'])).toBeNull();
  });
  it('a prerequisite without targets is passed through: it counts as passed when its own prerequisites are', () => {
    const bridged: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [{ id: 'root', prerequisiteIds: [] }, { id: 'bridge', prerequisiteIds: ['root'] }, { id: 'top', prerequisiteIds: ['bridge'] }],
      targets: [{ id: 'root-1', conceptId: 'root', revision: 'r1', requiredLevel: 2 }, { id: 'top-1', conceptId: 'top', revision: 'r1', requiredLevel: 2 }],
    };
    // A concept without targets is always oriented: only `top` can still be asked.
    expect(selectPretestConcept(bridged, ['root', 'bridge'], ['root-1'])).toBe('top');
    expect(selectPretestConcept(bridged, ['root', 'bridge'], [])).toBeNull();
  });
  it('returns null when every concept is oriented', () => {
    const all = roadmap.concepts.map(({ id }) => id);
    expect(selectPretestConcept(roadmap, all, roadmap.targets.map(({ id }) => id))).toBeNull();
  });
});

describe('classifyPretest', () => {
  it('orients a concept from the single answer on its probe: pass verifies it, partial or fail asks a check, «Non lo so» leaves it unassessed', () => {
    const probed: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [{ id: 'joins', prerequisiteIds: [] }],
      targets: [
        { id: 'j-1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
        { id: 'j-2', conceptId: 'joins', revision: 'r1', requiredLevel: 3 },
        { id: 'j-3', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const orient = (verdict: 'pass' | 'partial' | 'fail' | 'dont_know') => classifyPretest({
      roadmap: probed, runId: 'run-1', queriedConceptIds: ['joins'], now: new Date('2026-11-12T12:03:00.000Z'),
      responses: [{ evidenceId: 'probe', targetId: pretestProbeTarget(probed, 'joins')!.id, targetRevision: 'r1', level: 2, verdict, response: 'Una frase.',
        observedAt: '2026-11-12T12:01:00.000Z', validity: 'active', afterClarification: false, source: 'pretest' }],
    }).find(({ conceptId, origin }) => conceptId === 'joins' && origin === 'direct')?.status;
    expect(orient('pass')).toBe('verified_l2');
    expect(orient('partial')).toBe('needs_check');
    expect(orient('fail')).toBe('needs_check');
    expect(orient('dont_know')).toBe('unassessed');
  });

  it('verifies only observed current L2 targets and reports their direct support', () => {
    const currentRoadmap: RoadmapStructure = {
      version: 'roadmap-v3',
      concepts: [
        { id: 'base', prerequisiteIds: [] },
        { id: 'advanced', prerequisiteIds: ['base'] },
        { id: 'sibling', prerequisiteIds: [] },
      ],
      targets: [
        { id: 'base-target', conceptId: 'base', revision: 'r1', requiredLevel: 2 },
        { id: 'advanced-a', conceptId: 'advanced', revision: 'r3', requiredLevel: 3 },
        { id: 'advanced-b', conceptId: 'advanced', revision: 'r1', requiredLevel: 2 },
        { id: 'sibling-target', conceptId: 'sibling', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const responses = [
      {
        evidenceId: 'pass-a',
        targetId: 'advanced-a',
        targetRevision: 'r3',
        level: 2 as const,
        verdict: 'pass' as const,
        response: 'I can explain this.',
        observedAt: '2026-11-12T12:01:00.000Z',
        validity: 'active' as const,
        afterClarification: false,
      },
      {
        evidenceId: 'pass-b',
        targetId: 'advanced-b',
        targetRevision: 'r1',
        level: 2 as const,
        verdict: 'pass' as const,
        response: 'I can apply this.',
        observedAt: '2026-11-12T12:02:00.000Z',
        validity: 'active' as const,
        afterClarification: false,
      },
    ];

    const result = classifyPretest({
      roadmap: currentRoadmap,
      runId: 'run-1',
      queriedConceptIds: ['advanced'],
      responses,
      now: new Date('2026-11-12T12:03:00.000Z'),
    });

    expect(result.find(({ conceptId }) => conceptId === 'advanced')).toMatchObject({
      origin: 'direct',
      status: 'verified_l2',
      roadmapVersion: 'roadmap-v3',
      targetRevisions: [
        { targetId: 'advanced-a', revision: 'r3' },
        { targetId: 'advanced-b', revision: 'r1' },
      ],
      supportEvidenceIds: ['pass-a', 'pass-b'],
      supportOrientationIds: [],
      supportResponses: [
        { evidenceId: 'pass-a', targetId: 'advanced-a', targetRevision: 'r3', response: 'I can explain this.', verdict: 'pass' },
        { evidenceId: 'pass-b', targetId: 'advanced-b', targetRevision: 'r1', response: 'I can apply this.', verdict: 'pass' },
      ],
      occurredAt: '2026-11-12T12:03:00.000Z',
    });
    expect(result.some(({ conceptId }) => conceptId === 'sibling')).toBe(false);
    const singleTarget = classifyPretest({
      roadmap: currentRoadmap,
      runId: 'run-1',
      queriedConceptIds: ['advanced'],
      responses: [responses[0]!],
      now: new Date('2026-11-12T12:03:00.000Z'),
    });
    expect(singleTarget.find(({ conceptId }) => conceptId === 'advanced')).toMatchObject({
      origin: 'direct',
      status: 'verified_l2',
      targetRevisions: [{ targetId: 'advanced-a', revision: 'r3' }],
      supportEvidenceIds: ['pass-a'],
    });
    const incomplete = classifyPretest({
      roadmap: currentRoadmap,
      runId: 'run-1',
      queriedConceptIds: ['advanced'],
      responses: [
        responses[0]!,
        {
          evidenceId: 'unknown-b',
          targetId: 'advanced-b',
          targetRevision: 'r1',
          level: 2,
          verdict: 'dont_know',
          response: 'I do not know.',
          observedAt: '2026-11-12T12:02:00.000Z',
          validity: 'active',
          afterClarification: false,
        },
      ],
      now: new Date('2026-11-12T12:03:00.000Z'),
    });
    expect(incomplete).toMatchObject([{
      conceptId: 'advanced',
      origin: 'direct',
      status: 'unassessed',
      targetRevisions: [
        { targetId: 'advanced-a', revision: 'r3' },
        { targetId: 'advanced-b', revision: 'r1' },
      ],
      supportEvidenceIds: ['pass-a', 'unknown-b'],
    }]);
  });
  it('infers only current ancestors with no incompatible direct observation and keeps support references', () => {
    const graph: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'base', prerequisiteIds: [] },
        { id: 'middle', prerequisiteIds: ['base'] },
        { id: 'advanced', prerequisiteIds: ['middle'] },
        { id: 'downstream', prerequisiteIds: ['advanced'] },
      ],
      targets: [
        { id: 'base-target', conceptId: 'base', revision: 'r2', requiredLevel: 2 },
        { id: 'middle-target', conceptId: 'middle', revision: 'r1', requiredLevel: 2 },
        { id: 'advanced-target', conceptId: 'advanced', revision: 'r3', requiredLevel: 3 },
        { id: 'downstream-target', conceptId: 'downstream', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const pass = {
      evidenceId: 'advanced-pass',
      targetId: 'advanced-target',
      targetRevision: 'r3',
      level: 2 as const,
      verdict: 'pass' as const,
      response: 'I can explain the advanced concept.',
      observedAt: '2026-11-12T12:01:00.000Z',
      validity: 'active' as const,
      afterClarification: false,
    };
    const now = new Date('2026-11-12T12:03:00.000Z');
    const inferred = classifyPretest({
      roadmap: graph,
      runId: 'run-2',
      queriedConceptIds: ['advanced'],
      responses: [pass],
      now,
    });
    const advanced = inferred.find(({ conceptId }) => conceptId === 'advanced')!;

    expect(inferred.find(({ conceptId }) => conceptId === 'base')).toMatchObject({
      origin: 'inferred',
      status: 'presumed_known',
      targetRevisions: [{ targetId: 'base-target', revision: 'r2' }],
      supportEvidenceIds: ['advanced-pass'],
      supportOrientationIds: [advanced.id],
      supportResponses: [{
        evidenceId: 'advanced-pass',
        targetId: 'advanced-target',
        targetRevision: 'r3',
        response: 'I can explain the advanced concept.',
        verdict: 'pass',
        occurredAt: '2026-11-12T12:01:00.000Z',
      }],
      occurredAt: '2026-11-12T12:03:00.000Z',
    });
    expect(inferred.find(({ conceptId }) => conceptId === 'middle')?.status).toBe('presumed_known');
    expect(inferred.some(({ conceptId }) => conceptId === 'downstream')).toBe(false);
    const withDirectUnassessed = classifyPretest({
      roadmap: graph,
      runId: 'run-2',
      queriedConceptIds: ['advanced', 'base'],
      responses: [pass],
      now,
    });
    expect(withDirectUnassessed.find(({ conceptId, origin }) => conceptId === 'base' && origin === 'direct')?.status)
      .toBe('unassessed');
    expect(withDirectUnassessed.find(({ conceptId, origin }) => conceptId === 'base' && origin === 'inferred')?.status)
      .toBe('presumed_known');

    const withDirectDifficulty = classifyPretest({
      roadmap: graph,
      runId: 'run-2',
      queriedConceptIds: ['advanced'],
      responses: [
        pass,
        {
          evidenceId: 'base-fail',
          targetId: 'base-target',
          targetRevision: 'r2',
          level: 2,
          verdict: 'fail',
          response: 'I cannot explain this.',
          observedAt: '2026-11-12T12:02:00.000Z',
          validity: 'active',
          afterClarification: false,
        },
      ],
      now,
    });

    expect(withDirectDifficulty.find(({ conceptId }) => conceptId === 'base')).toMatchObject({
      origin: 'direct',
      status: 'needs_check',
      supportEvidenceIds: ['base-fail'],
    });
    expect(withDirectDifficulty.filter(({ conceptId }) => conceptId === 'base')).toHaveLength(1);
    expect(withDirectDifficulty.find(({ conceptId }) => conceptId === 'middle')?.status).toBe('presumed_known');
    expect(withDirectDifficulty.some(({ conceptId, status }) => conceptId === 'downstream' && status === 'needs_check')).toBe(false);
    const withDirectPass = classifyPretest({
      roadmap: graph,
      runId: 'run-2',
      queriedConceptIds: ['advanced'],
      responses: [
        pass,
        {
          evidenceId: 'base-pass',
          targetId: 'base-target',
          targetRevision: 'r2',
          level: 2,
          verdict: 'pass',
          response: 'I can explain this.',
          observedAt: '2026-11-12T12:02:00.000Z',
          validity: 'active',
          afterClarification: false,
        },
      ],
      now,
    });

    expect(withDirectPass.find(({ conceptId }) => conceptId === 'base')).toMatchObject({
      origin: 'direct',
      status: 'verified_l2',
      supportEvidenceIds: ['base-pass'],
    });
    expect(withDirectPass.filter(({ conceptId }) => conceptId === 'base')).toHaveLength(1);
  });
  it('retains direct difficulty after interruption and treats insufficient or technical data as unassessed', () => {
    const graph: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'interrupted', prerequisiteIds: [] },
        { id: 'descendant', prerequisiteIds: ['interrupted'] },
        { id: 'insufficient', prerequisiteIds: [] },
        { id: 'technical', prerequisiteIds: [] },
      ],
      targets: [
        { id: 'interrupted-a', conceptId: 'interrupted', revision: 'r1', requiredLevel: 2 },
        { id: 'interrupted-b', conceptId: 'interrupted', revision: 'r1', requiredLevel: 2 },
        { id: 'descendant-target', conceptId: 'descendant', revision: 'r1', requiredLevel: 2 },
        { id: 'insufficient-target', conceptId: 'insufficient', revision: 'r1', requiredLevel: 2 },
        { id: 'technical-target', conceptId: 'technical', revision: 'r1', requiredLevel: 2 },
      ],
    };

    const result = classifyPretest({
      roadmap: graph,
      runId: 'run-3',
      queriedConceptIds: ['interrupted', 'insufficient', 'technical'],
      responses: [
        {
          evidenceId: 'partial-interrupted',
          targetId: 'interrupted-a',
          targetRevision: 'r1',
          level: 2,
          verdict: 'partial',
          response: 'I can explain part of this.',
          observedAt: '2026-11-12T12:01:00.000Z',
          validity: 'active',
          afterClarification: false,
        },
        {
          evidenceId: 'technical-error',
          targetId: 'technical-target',
          targetRevision: 'r1',
          level: 2,
          verdict: 'technical_failure',
          response: 'The evaluator was unavailable.',
          observedAt: '2026-11-12T12:02:00.000Z',
          validity: 'active',
          afterClarification: false,
        },
      ],
      now: new Date('2026-11-12T12:03:00.000Z'),
    });

    expect(result.find(({ conceptId }) => conceptId === 'interrupted')).toMatchObject({
      origin: 'direct',
      status: 'needs_check',
      supportEvidenceIds: ['partial-interrupted'],
      targetRevisions: [{ targetId: 'interrupted-a', revision: 'r1' }],
    });
    expect(result.find(({ conceptId }) => conceptId === 'insufficient')?.status).toBe('unassessed');
    expect(result.find(({ conceptId }) => conceptId === 'technical')).toMatchObject({
      origin: 'direct',
      status: 'unassessed',
      supportEvidenceIds: ['technical-error'],
      supportResponses: [{ evidenceId: 'technical-error', verdict: 'technical_failure' }],
    });
    expect(result.some(({ conceptId }) => conceptId === 'descendant')).toBe(false);
  });
  it('re-evaluates inferred scope when revisions change and drops inference when support is lost', () => {
    const currentRoadmap: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'base', prerequisiteIds: [] },
        { id: 'advanced', prerequisiteIds: ['base'] },
      ],
      targets: [
        { id: 'base-target', conceptId: 'base', revision: 'r1', requiredLevel: 2 },
        { id: 'advanced-target', conceptId: 'advanced', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const pass = {
      evidenceId: 'advanced-pass',
      targetId: 'advanced-target',
      targetRevision: 'r1',
      level: 2 as const,
      verdict: 'pass' as const,
      response: 'I can explain the advanced concept.',
      observedAt: '2026-11-12T12:01:00.000Z',
      validity: 'active' as const,
      afterClarification: false,
    };
    const first = classifyPretest({
      roadmap: currentRoadmap,
      runId: 'run-4',
      queriedConceptIds: ['advanced'],
      responses: [pass],
      now: new Date('2026-11-12T12:02:00.000Z'),
    });
    const revisedRoadmap: RoadmapStructure = {
      ...currentRoadmap,
      version: 'roadmap-v2',
      targets: currentRoadmap.targets.map((target) =>
        target.id === 'base-target' ? { ...target, revision: 'r2' } : target,
      ),
    };
    const revised = classifyPretest({
      roadmap: revisedRoadmap,
      runId: 'run-4',
      queriedConceptIds: ['advanced'],
      responses: [pass],
      now: new Date('2026-11-12T12:03:00.000Z'),
    });

    expect(revised.find(({ conceptId }) => conceptId === 'base')).toMatchObject({
      origin: 'inferred',
      status: 'presumed_known',
      roadmapVersion: 'roadmap-v2',
      targetRevisions: [{ targetId: 'base-target', revision: 'r2' }],
      supportEvidenceIds: ['advanced-pass'],
    });
    expect(revised.find(({ conceptId }) => conceptId === 'base')?.id)
      .not.toBe(first.find(({ conceptId }) => conceptId === 'base')?.id);

    const unsupported = classifyPretest({
      roadmap: revisedRoadmap,
      runId: 'run-4',
      queriedConceptIds: ['advanced'],
      responses: [{ ...pass, validity: 'contested' }],
      now: new Date('2026-11-12T12:04:00.000Z'),
    });
    expect(unsupported.find(({ conceptId }) => conceptId === 'advanced')).toMatchObject({
      origin: 'direct',
      status: 'unassessed',
      supportEvidenceIds: [],
    });
    expect(unsupported.some(({ conceptId, origin }) => conceptId === 'base' && origin === 'inferred')).toBe(false);
    const revisedSourceRoadmap: RoadmapStructure = {
      ...currentRoadmap,
      version: 'roadmap-v2',
      targets: currentRoadmap.targets.map((target) =>
        target.id === 'advanced-target' ? { ...target, revision: 'r2' } : target,
      ),
    };
    const staleSource = classifyPretest({
      roadmap: revisedSourceRoadmap,
      runId: 'run-4',
      queriedConceptIds: ['advanced'],
      responses: [pass],
      now: new Date('2026-11-12T12:05:00.000Z'),
    });
    expect(staleSource.find(({ conceptId }) => conceptId === 'advanced')?.status).toBe('unassessed');
    expect(staleSource.some(({ conceptId, origin }) => conceptId === 'base' && origin === 'inferred')).toBe(false);
  });
  it('lets the newest direct observation of a target and revision prevail, keeps the earlier ones readable and rebuilds the inferences', () => {
    const chain: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [{ id: 'base', prerequisiteIds: [] }, { id: 'advanced', prerequisiteIds: ['base'] }],
      targets: [
        { id: 'base-target', conceptId: 'base', revision: 'r1', requiredLevel: 2 },
        { id: 'advanced-target', conceptId: 'advanced', revision: 'r1', requiredLevel: 3 },
      ],
    };
    const observation = (evidenceId: string, verdict: 'pass' | 'fail', observedAt: string, source: 'pretest' | 'exercise', level: 2 | 3 = 2) => ({
      evidenceId, administrationId: `${evidenceId}-exercise`, source, targetId: 'advanced-target', targetRevision: 'r1', level, verdict,
      response: verdict, observedAt, validity: 'active' as const, afterClarification: false,
    });
    const pretestPass = observation('pretest-pass', 'pass', '2026-11-12T12:00:00.000Z', 'pretest');
    const now = new Date('2026-11-12T13:00:00.000Z');
    const before = classifyPretest({ roadmap: chain, runId: 'run-5', queriedConceptIds: ['advanced'], responses: [pretestPass], now });
    expect(before.find(({ conceptId }) => conceptId === 'base')).toMatchObject({ origin: 'inferred', status: 'presumed_known' });

    // A later failed check on the same target and revision prevails: the descendant needs a check and the inference loses its support.
    const laterFail = observation('later-fail', 'fail', '2026-11-12T12:30:00.000Z', 'exercise');
    const failed = classifyPretest({ roadmap: chain, runId: 'run-5', queriedConceptIds: ['advanced'], responses: [laterFail, pretestPass], now });
    const advanced = failed.find(({ conceptId }) => conceptId === 'advanced')!;
    expect(advanced).toMatchObject({ origin: 'direct', status: 'needs_check', supportEvidenceIds: ['later-fail'] });
    // The origin stays readable: the pretest observation is kept as superseded, with its source and exercise.
    expect(advanced.supportResponses.map(({ evidenceId, source }) => [evidenceId, source])).toEqual([['later-fail', 'exercise']]);
    expect(advanced.supersededResponses?.map(({ evidenceId, source, administrationId }) => [evidenceId, source, administrationId])).toEqual([['pretest-pass', 'pretest', 'pretest-pass-exercise']]);
    expect(failed.some(({ conceptId }) => conceptId === 'base')).toBe(false);

    // A still later pass prevails again, and the inference is rebuilt on it.
    const laterPass = observation('later-pass', 'pass', '2026-11-12T12:45:00.000Z', 'exercise', 3);
    const passed = classifyPretest({ roadmap: chain, runId: 'run-5', queriedConceptIds: ['advanced'], responses: [pretestPass, laterFail, laterPass], now });
    expect(passed.find(({ conceptId }) => conceptId === 'advanced')).toMatchObject({ status: 'verified_l2', supportEvidenceIds: ['later-pass'] });
    expect(passed.find(({ conceptId }) => conceptId === 'base')).toMatchObject({ origin: 'inferred', status: 'presumed_known', supportEvidenceIds: ['later-pass'] });

    // A direct observation on the ancestor always prevails over the inference.
    const baseFail = { ...observation('base-fail', 'fail', '2026-11-12T12:50:00.000Z', 'exercise'), targetId: 'base-target' };
    const direct = classifyPretest({ roadmap: chain, runId: 'run-5', queriedConceptIds: ['advanced'], responses: [pretestPass, baseFail], now });
    expect(direct.filter(({ conceptId }) => conceptId === 'base')).toEqual([expect.objectContaining({ origin: 'direct', status: 'needs_check' })]);
  });

  it('lets a later pretest run that asks a target again replace the earlier runs there, keeping its own answers together and the other targets as they were', () => {
    const probed: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [{ id: 'base', prerequisiteIds: [] }, { id: 'joins', prerequisiteIds: ['base'] }],
      targets: [
        { id: 'b-1', conceptId: 'base', revision: 'r1', requiredLevel: 2 },
        { id: 'j-1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
        { id: 'j-2', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const answer = (evidenceId: string, targetId: string, verdict: 'pass' | 'fail', observedAt: string, run: string | null): PretestResponseObservation => ({
      evidenceId, administrationId: `${evidenceId}-exercise`, targetId, targetRevision: 'r1', level: 2, verdict, response: verdict,
      observedAt, validity: 'active', afterClarification: false, ...(run ? { source: 'pretest' as const, assessmentRunId: run } : { source: 'exercise' as const }),
    });
    const orient = (...responses: PretestResponseObservation[]): PretestOrientation[] => classifyPretest({
      roadmap: probed, runId: 'run-2', queriedConceptIds: ['joins'], responses, now: new Date('2026-11-13T12:00:00.000Z'),
    });
    const joins = (orientations: PretestOrientation[]): PretestOrientation => orientations.find(({ conceptId, origin }) => conceptId === 'joins' && origin === 'direct')!;
    const firstFail = answer('run-1-fail', 'j-1', 'fail', '2026-11-12T10:00:00.000Z', 'run-1');
    const redonePass = answer('run-2-pass', 'j-1', 'pass', '2026-11-13T10:00:00.000Z', 'run-2');

    // The probe failed in an earlier run and passed in the later one: the later answer orients today, the earlier one stays readable.
    const redone = orient(firstFail, redonePass);
    expect(joins(redone)).toMatchObject({ status: 'verified_l2', supportEvidenceIds: ['run-2-pass'], targetRevisions: [{ targetId: 'j-1', revision: 'r1' }] });
    expect(joins(redone).supersededResponses?.map(({ evidenceId, source }) => [evidenceId, source])).toEqual([['run-1-fail', 'pretest']]);
    expect(redone.find(({ conceptId }) => conceptId === 'base')).toMatchObject({ origin: 'inferred', status: 'presumed_known', supportEvidenceIds: ['run-2-pass'] });
    expect(probeVerifiedConceptIds(redone, probed.targets)).toEqual(new Set(['joins']));

    // Within the later run every answer on the target still counts together: a fail beside the pass keeps the node to check.
    const mixed = orient(firstFail, redonePass, answer('run-2-fail', 'j-1', 'fail', '2026-11-13T10:05:00.000Z', 'run-2'));
    expect(joins(mixed)).toMatchObject({ status: 'needs_check', supportEvidenceIds: ['run-2-pass', 'run-2-fail'] });

    // A target the later run did not ask keeps its earlier answer.
    const otherTarget = orient(answer('run-1-other', 'j-2', 'fail', '2026-11-12T10:01:00.000Z', 'run-1'), firstFail, redonePass);
    expect(joins(otherTarget)).toMatchObject({ status: 'needs_check', supportEvidenceIds: ['run-1-other', 'run-2-pass'] });

    // A contested redo is no valid answer: the earlier run's answer still orients the target.
    expect(joins(orient(firstFail, { ...redonePass, validity: 'contested' }))).toMatchObject({ status: 'needs_check', supportEvidenceIds: ['run-1-fail'] });

    // Study checks keep their place in the order: a later study fail prevails over the redone pass, a redo prevails over an earlier study pass.
    expect(joins(orient(firstFail, redonePass, answer('study-fail', 'j-1', 'fail', '2026-11-13T11:00:00.000Z', null))))
      .toMatchObject({ status: 'needs_check', supportEvidenceIds: ['study-fail'] });
    expect(joins(orient(answer('study-pass', 'j-1', 'pass', '2026-11-12T11:00:00.000Z', null), answer('run-2-fail', 'j-1', 'fail', '2026-11-13T10:00:00.000Z', 'run-2'))))
      .toMatchObject({ status: 'needs_check', supportEvidenceIds: ['run-2-fail'] });
  });
});

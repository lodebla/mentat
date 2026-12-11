import { describe, expect, it } from 'vitest';
import { calculateLearningState, classifyPretest } from './index.js';
import type {
  Evidence,
  EvidenceVerdict,
  EvidenceValidityEvent,
  LearningFacts,
  LearningState,
  ProgressParameters,
  RoadmapStructure,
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


function roadmap(
  targets: readonly RoadmapStructure['targets'][number][],
  prerequisites: readonly string[] = [],
): RoadmapStructure {
  const concepts = new Set(targets.map(({ conceptId }) => conceptId));
  return {
    version: 'roadmap-v1',
    concepts: [
      { id: 'c', prerequisiteIds: [...prerequisites] },
      ...[...concepts]
        .filter((id) => id !== 'c')
        .map((id) => ({ id, prerequisiteIds: [] })),
    ],
    targets,
  };
}

type EvidenceInput = Partial<Omit<Evidence, 'id' | 'targetId' | 'verdict'>> &
  Pick<Evidence, 'id' | 'targetId'> & { readonly outcome: EvidenceVerdict };

function exercise(input: EvidenceInput): Evidence {
  const { outcome, ...overrides } = input;
  return {
    administrationId: `administration-${input.id}`,
    poolItemId: `item-${input.id}`,
    poolItemVersion: 'item-v1',
    targetRevision: 'r1',
    snapshotId: null,
    level: 2,
    administrationType: 'exercise',
    response: 'learner response',
    answeredAt: '2026-01-02T03:04:05.000Z',
    recordedAt: '2026-01-02T03:04:06.000Z',
    sequence: 1,
    afterClarification: false,
    perceivedDifficulty: null,
    reviewerVersion: 'reviewer-v1',
    engineVersion: 'progress-engine-v1',
    policyVersion: 'policy-v1',
    ...overrides,
    verdict: outcome,
  };
}

function evaluate(roadmapInput: RoadmapStructure, facts: LearningFacts, state = emptyState) {
  return calculateLearningState({
    roadmap: roadmapInput,
    state,
    facts,
    parameters,
    now: new Date('2026-02-03T04:05:06.000Z'),
  });
}

function calculate(
  targets: readonly RoadmapStructure['targets'][number][],
  evidences: readonly Evidence[],
  options: {
    readonly state?: LearningState;
    readonly prerequisites?: readonly string[];
    readonly pretestOrientations?: LearningFacts['pretestOrientations'];
    readonly validityEvents?: readonly EvidenceValidityEvent[];
    readonly accessRequest?: LearningFacts['accessRequest'];
  } = {},
) {
  return evaluate(roadmap(targets, options.prerequisites), {
    evidence: evidences,
    validityEvents: options.validityEvents ?? [],
    pretestOrientations: options.pretestOrientations ?? [],
    ...(options.accessRequest ? { accessRequest: options.accessRequest } : {}),
  }, options.state ?? emptyState);
}

describe('calculateLearningState progress', () => {
  it('moves a target to learning on its first administration without granting a milestone', () => {
    const result = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [exercise({ id: 'ex1', targetId: 't1', outcome: 'fail' })],
    );

    expect(result.projections.targets).toEqual([
      expect.objectContaining({
        targetId: 't1',
        progress: 'learning',
        startedAt: '2026-01-02T03:04:05.000Z',
        firstAttemptAt: '2026-01-02T03:04:05.000Z',
      }),
    ]);
    expect(result.concessions.targetStarted).toEqual([
      expect.objectContaining({ type: 'TargetStarted', targetId: 't1', firstEvidenceId: 'ex1' }),
    ]);
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.concessions.conceptLearned).toEqual([]);
  });

  it('grants learned from one valid pass on the current revision at the required level, including the first exercise', () => {
    const result = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [exercise({ id: 'ex1', targetId: 't1', outcome: 'pass' })],
    );

    expect(result.projections.targets[0]).toMatchObject({ targetId: 't1', progress: 'learned', needsVerification: false });
    expect(result.projections.targets[0]).toMatchObject({
      calculatedAt: '2026-02-03T04:05:06.000Z',
      scope: { conceptId: 'c', targetRevision: 'r1', requiredLevel: 2 },
      support: { evidenceIds: ['ex1'], qualifyingEvidenceIds: ['ex1'], milestoneEvidenceId: 'ex1' },
      rules: { engineVersion: 'progress-engine-v1', ruleVersion: 'progress-v1' },
    });
    expect(result.concessions.targetLearned).toEqual([
      expect.objectContaining({
        type: 'TargetLearned',
        targetId: 't1',
        evidenceId: 'ex1',
        targetRevision: 'r1',
        requiredLevel: 2,
        answeredAt: '2026-01-02T03:04:05.000Z',
        grantedAt: '2026-02-03T04:05:06.000Z',
        scope: { conceptId: 'c', targetId: 't1', targetRevision: 'r1', requiredLevel: 2 },
        support: { evidenceId: 'ex1', sequence: 1 },
        ruleVersion: 'progress-v1',
      }),
    ]);
    expect(result.concessions.conceptLearned).toEqual([
      expect.objectContaining({ type: 'ConceptLearned', conceptId: 'c', targetIds: ['t1'] }),
    ]);
    expect(result.projections.concepts[0]).toMatchObject({
      learnedAt: '2026-02-03T04:05:06.000Z',
      scope: {
        roadmapVersion: 'roadmap-v1',
        targets: [{ targetId: 't1', revision: 'r1', requiredLevel: 2 }],
        milestoneTargetIds: ['t1'],
      },
      support: { targetLearnedEvidenceIds: ['ex1'] },
      rules: { engineVersion: 'progress-engine-v1', ruleVersion: 'progress-v1' },
    });
  });

  it('does not accumulate partial results or grant on an old revision or a lower level', () => {
    const targets = [{ id: 't1', conceptId: 'c', revision: 'r2', requiredLevel: 3 as const }];
    const result = calculate(targets, [
      exercise({ id: 'partial', targetId: 't1', outcome: 'partial' }),
      exercise({ id: 'old-pass', targetId: 't1', targetRevision: 'r1', level: 3, outcome: 'pass', sequence: 2 }),
      exercise({ id: 'low-pass', targetId: 't1', level: 2, outcome: 'pass', sequence: 3 }),
    ]);

    expect(result.projections.targets[0]!.progress).toBe('learning');
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.concessions.conceptLearned).toEqual([]);
  });

  it('grants nothing from a pretest answer: no start, attempt or learned target; a later study pass grants them', () => {
    const targets = [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const }];
    const pretest = exercise({ id: 'pretest-pass', targetId: 't1', level: 2, outcome: 'pass', administrationType: 'pretest' });
    const hinted = calculate(targets, [pretest]);
    expect(hinted.projections.targets[0]).toMatchObject({ progress: 'unseen', learnedAt: null });
    expect(hinted.concessions).toMatchObject({ targetStarted: [], targetAttempted: [], targetLearned: [], conceptLearned: [] });

    const studied = calculate(targets, [pretest, exercise({ id: 'study-pass', targetId: 't1', level: 2, outcome: 'pass', sequence: 2, answeredAt: '2026-01-03T03:04:05.000Z' })]);
    expect(studied.concessions.targetStarted).toEqual([expect.objectContaining({ targetId: 't1', firstEvidenceId: 'study-pass' })]);
    expect(studied.concessions.targetAttempted).toEqual([expect.objectContaining({ targetId: 't1', firstEvidenceId: 'study-pass' })]);
    expect(studied.concessions.targetLearned).toEqual([expect.objectContaining({ targetId: 't1', evidenceId: 'study-pass' })]);
  });

  it('preserves learned after later errors and keeps new targets unseen after a concept milestone', () => {
    const originalTarget = { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const };
    const first = calculate([originalTarget], [exercise({ id: 'pass', targetId: 't1', outcome: 'pass' })]);
    const patched = calculate(
      [originalTarget, { id: 't2', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [
        exercise({ id: 'pass', targetId: 't1', outcome: 'pass' }),
        exercise({ id: 'later-fail', targetId: 't1', outcome: 'fail', sequence: 2 }),
      ],
      { state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory } },
    );

    expect(patched.projections.concepts[0]!.progress).toBe('learned');
    expect(patched.projections.targets).toEqual([
      expect.objectContaining({ targetId: 't1', progress: 'learned', needsVerification: false }),
      expect.objectContaining({ targetId: 't2', progress: 'unseen' }),
    ]);
    expect(patched.concessions.targetLearned).toEqual(first.concessions.targetLearned);
  });
});
describe('calculateLearningState facts and dimensions', () => {
  it('counts distinct real attempts but never grants from empty, off-topic, unknown or technical outcomes', () => {
    const targets = ['dont', 'empty', 'offtopic', 'technical'].map((id) => ({
      id,
      conceptId: 'c',
      revision: 'r1',
      requiredLevel: 2 as const,
    }));
    const result = calculate(targets, [
      exercise({ id: 'ex-dont', targetId: 'dont', outcome: 'dont_know' }),
      exercise({ id: 'ex-empty', targetId: 'empty', outcome: 'empty', sequence: 2 }),
      exercise({ id: 'ex-offtopic', targetId: 'offtopic', outcome: 'off_topic', sequence: 3 }),
      exercise({ id: 'ex-technical', targetId: 'technical', outcome: 'technical_failure', sequence: 4 }),
    ]);

    expect(result.concessions.targetStarted).toHaveLength(4);
    expect(result.concessions.targetAttempted).toEqual([]);
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.projections.targets.every(({ progress }) => progress === 'learning')).toBe(true);
    expect(result.projections.targets.every(({ firstAttemptAt }) => firstAttemptAt === null)).toBe(true);
  });

  it('counts contested and after-clarification answers as attempts without using them for new milestones', () => {
    const result = calculate(
      [
        { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
        { id: 't2', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
      ],
      [
        exercise({ id: 'contested', targetId: 't1', outcome: 'pass' }),
        exercise({ id: 'clarified', targetId: 't2', outcome: 'pass', afterClarification: true, sequence: 2 }),
      ],
      {
        validityEvents: [{
          eventId: 'contest-contested',
          evidenceId: 'contested',
          sequence: 3,
          occurredAt: '2026-01-03T00:00:00.000Z',
          type: 'contested',
          reason: 'The verdict is disputed.',
        }],
      },
    );

    expect(result.concessions.targetAttempted.map(({ targetId }) => targetId)).toEqual(['t1', 't2']);
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.projections.targets.every(({ progress }) => progress === 'learning')).toBe(true);
  });

  it('marks historical learning for verification when current-revision support is absent', () => {
    const first = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [exercise({ id: 'pass', targetId: 't1', outcome: 'pass' })],
    );
    const oldRevisionPass = exercise({
      id: 'old-revision-pass',
      targetId: 't1',
      targetRevision: 'r1',
      outcome: 'pass',
    });
    const revised = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r2', requiredLevel: 2 }],
      [oldRevisionPass],
      { state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory } },
    );

    expect(revised.projections.targets[0]).toMatchObject({ progress: 'learned', needsVerification: true });
  });
  it('requires verification after a revision but a qualifying proof on the new revision clears it', () => {
    const first = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [exercise({ id: 'fail', targetId: 't1', outcome: 'fail' })],
    );
    const state = { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory };
    const revised = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r2', requiredLevel: 2 }],
      [],
      { state },
    );
    const reconfirmed = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r2', requiredLevel: 2 }],
      [exercise({ id: 'reconfirmed', targetId: 't1', targetRevision: 'r2', outcome: 'pass', sequence: 2 })],
      { state },
    );

    expect(revised.projections.targets[0]).toMatchObject({ progress: 'learning', needsVerification: true });
    expect(reconfirmed.projections.targets[0]).toMatchObject({ progress: 'learned', needsVerification: false });
  });

  it('V02: an L2 pass does not clear a reconfirmation that needs L3, and a late evaluation stays on the revision of its administration', () => {
    const first = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 3 }],
      [exercise({ id: 'l3', targetId: 't1', outcome: 'pass', level: 3 })],
    );
    const state = { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory };
    const revised = [{ id: 't1', conceptId: 'c', revision: 'r2', requiredLevel: 3 as const }];
    const levelTwo = calculate(revised, [exercise({ id: 'l2', targetId: 't1', targetRevision: 'r2', outcome: 'pass', level: 2, sequence: 2 })], { state });
    // Administered on r1, evaluated after the patch: it stays an r1 fact.
    const late = calculate(revised, [exercise({ id: 'late', targetId: 't1', targetRevision: 'r1', outcome: 'pass', level: 3, sequence: 3 })], { state });
    const levelThree = calculate(revised, [exercise({ id: 'l3-r2', targetId: 't1', targetRevision: 'r2', outcome: 'pass', level: 3, sequence: 4 })], { state });

    expect(levelTwo.projections.targets[0]).toMatchObject({ progress: 'learned', needsVerification: true });
    expect(late.projections.targets[0]).toMatchObject({ progress: 'learned', needsVerification: true });
    expect(levelThree.projections.targets[0]).toMatchObject({ progress: 'learned', needsVerification: false });
  });

  it('keeps a milestone after its supporting evidence is contested', () => {
    const originalEvidence = exercise({ id: 'pass', targetId: 't1', outcome: 'pass' });
    const first = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [originalEvidence],
    );
    const recalculated = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [originalEvidence],
      {
        state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory },
        validityEvents: [{
          eventId: 'contest-pass',
          evidenceId: 'pass',
          sequence: 2,
          occurredAt: '2026-01-03T00:00:00.000Z',
          type: 'contested',
          reason: 'The verdict is disputed.',
        }],
      },
    );

    expect(recalculated.projections.targets[0]).toMatchObject({
      progress: 'learned',
      needsVerification: true,
    });
    expect(recalculated.concessions.targetLearned).toEqual(first.concessions.targetLearned);
    expect(originalEvidence).toMatchObject({ verdict: 'pass', response: 'learner response' });
    expect(recalculated.projections.evidenceValidity).toEqual([
      { evidenceId: 'pass', validity: 'contested', eventId: 'contest-pass' },
    ]);
  });

  it('excludes after-clarification evidence from current mastery and memory support', () => {
    const clarified = exercise({
      id: 'clarified',
      targetId: 't1',
      outcome: 'pass',
      afterClarification: true,
    });
    const state: LearningState = {
      ...emptyState,
      mastery: [{
        targetId: 't1',
        targetRevision: 'r1',
        status: 'estimated',
        ratingByLevel: [{ level: 2, rating: 1200 }],
        observedAt: '2026-01-02T00:00:00.000Z',
        supportEvidenceIds: ['clarified'],
        ruleVersion: 'elo-v1',
      }],
      memory: [{
        targetId: 't1',
        targetRevision: 'r1',
        status: 'scheduled',
        dueAt: '2026-02-02T00:00:00.000Z',
        lastRecallAt: '2026-01-02T00:00:00.000Z',
        supportEvidenceIds: ['clarified'],
        schedulerVersion: 'fsrs-v1',
      }],
    };
    const result = calculate(
      [{ id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [clarified],
      { state },
    );

    expect(result.concessions.targetAttempted).toHaveLength(1);
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.projections.mastery[0]).toEqual({ targetId: 't1', targetRevision: 'r1', status: 'unknown' });
    expect(result.projections.memory[0]).toEqual({
      targetId: 't1',
      targetRevision: 'r1',
      status: 'unknown',
      dueAt: null,
    });
  });
  it('marks a historically learned concept consolidated after every current target passes a deferred review', () => {
    const target = { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const };
    const first = calculate([target], [exercise({ id: 'learned', targetId: 't1', outcome: 'pass' })]);
    const deferredReview = exercise({
      id: 'deferred-review',
      targetId: 't1',
      outcome: 'pass',
      administrationType: 'deferred_review',
      sequence: 2,
      answeredAt: '2026-03-02T03:04:05.000Z',
    });
    const result = calculate([target], [deferredReview], {
      state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory },
    });

    expect(result.projections.concepts[0]).toMatchObject({
      progress: 'learned',
      consolidated: true,
      support: { deferredReviewEvidenceIds: ['deferred-review'] },
    });
  });

  it('does not consolidate a concept when one current target lacks a valid deferred review', () => {
    const targets = [
      { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
      { id: 't2', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const first = calculate(targets, [
      exercise({ id: 'pass-t1', targetId: 't1', outcome: 'pass' }),
      exercise({ id: 'pass-t2', targetId: 't2', outcome: 'pass', sequence: 2 }),
    ]);
    const reviews = [
      exercise({
        id: 'review-t1',
        targetId: 't1',
        outcome: 'pass',
        administrationType: 'deferred_review',
        sequence: 3,
      }),
      exercise({
        id: 'old-review-t2',
        targetId: 't2',
        targetRevision: 'r0',
        outcome: 'pass',
        administrationType: 'deferred_review',
        sequence: 4,
      }),
    ];
    const result = calculate(targets, reviews, {
      state: { ...first.concessions, mastery: first.projections.mastery, memory: first.projections.memory },
    });

    expect(result.projections.concepts[0]).toMatchObject({
      progress: 'learned',
      consolidated: false,
      support: { deferredReviewEvidenceIds: ['review-t1'] },
    });
  });


  it('keeps mastery and memory independent from progress and leaves an unknown schedule unknown', () => {
    const state: LearningState = {
      ...emptyState,
      mastery: [
        {
          targetId: 't1',
          targetRevision: 'r1',
          status: 'estimated',
          ratingByLevel: [{ level: 2, rating: 1337 }],
          observedAt: '2026-01-01T00:00:00.000Z',
          supportEvidenceIds: ['pass'],
          ruleVersion: 'elo-v1',
        },
        {
          targetId: 't2',
          targetRevision: 'r1',
          status: 'estimated',
          ratingByLevel: [{ level: 2, rating: 1400 }],
          observedAt: '2026-01-01T00:00:00.000Z',
          supportEvidenceIds: ['old-revision-evidence'],
          ruleVersion: 'elo-v1',
        },
      ],
      memory: [
        { targetId: 't1', targetRevision: 'r1', status: 'unknown', dueAt: null },
        {
          targetId: 't2',
          targetRevision: 'r1',
          status: 'scheduled',
          dueAt: '2026-02-01T00:00:00.000Z',
          lastRecallAt: '2026-01-01T00:00:00.000Z',
          supportEvidenceIds: ['old-revision-evidence'],
          schedulerVersion: 'fsrs-v1',
        },
      ],
    };
    const result = calculate(
      [
        { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
        { id: 't2', conceptId: 'c', revision: 'r2', requiredLevel: 2 },
      ],
      [exercise({ id: 'pass', targetId: 't1', outcome: 'pass' })],
      { state },
    );

    expect(result.projections.targets[0]!.progress).toBe('learned');
    expect(result.projections.mastery[0]).toEqual(state.mastery[0]);
    expect(result.projections.memory[0]).toEqual(state.memory[0]);
    expect(result.projections.mastery[1]).toEqual({ targetId: 't2', targetRevision: 'r2', status: 'unknown' });
    expect(result.projections.memory[1]).toEqual({
      targetId: 't2',
      targetRevision: 'r2',
      status: 'unknown',
      dueAt: null,
    });
    expect(result.concessions).not.toHaveProperty('mastery');
    expect(result.concessions).not.toHaveProperty('memory');
  });

  it('blocks an empty concept and warns, rather than blocks, target counts outside three to seven', () => {
    const empty = calculate([], []);
    const tooFew = calculate(
      [
        { id: 't1', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
        { id: 't2', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
      ],
      [],
    );
    const recommended = calculate(
      ['t1', 't2', 't3'].map((id) => ({ id, conceptId: 'c', revision: 'r1', requiredLevel: 2 as const })),
      [],
    );

    expect(empty.structure.blockers).toEqual([expect.objectContaining({ code: 'zero_targets', conceptId: 'c' })]);
    expect(empty.projections.concepts[0]!.progress).toBe('unseen');
    expect(empty.concessions.conceptLearned).toEqual([]);
    expect(tooFew.structure.warnings).toEqual([
      expect.objectContaining({ code: 'target_count_outside_recommended_range', targetCount: 2 }),
    ]);
    expect(tooFew.structure.blockers).toEqual([]);
    expect(recommended.structure.warnings).toEqual([]);
  });

  it('does not treat an empty node with an old milestone as learned or prerequisite-ready', () => {
    const priorState: LearningState = {
      ...emptyState,
      conceptLearned: [{
        type: 'ConceptLearned',
        conceptId: 'empty',
        targetIds: ['archived-target'],
        targetRevisions: [{ targetId: 'archived-target', revision: 'r1' }],
        grantedAt: '2026-01-01T00:00:00.000Z',
        scope: { roadmapVersion: 'roadmap-v1', targetIds: ['archived-target'] },
        support: { targetLearnedEvidenceIds: ['archived-evidence'] },
        ruleVersion: 'progress-v1',
      }],
    };
    const result = evaluate({
      version: 'roadmap-v1',
      concepts: [
        { id: 'empty', prerequisiteIds: [] },
        { id: 'downstream', prerequisiteIds: ['empty'] },
      ],
      targets: [{ id: 'downstream-target', conceptId: 'downstream', revision: 'r1', requiredLevel: 2 }],
    }, { evidence: [], validityEvents: [], pretestOrientations: [] }, priorState);

    expect(result.projections.concepts.find(({ conceptId }) => conceptId === 'empty')?.progress).toBe('unseen');
    expect(result.concessions.conceptLearned).toEqual(priorState.conceptLearned);
    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'downstream')?.prerequisites[0]?.learned).toBe(false);
  });
  it('warns above seven targets while leaving the recommended range unblocked', () => {
    const eight = calculate(
      Array.from({ length: 8 }, (_, index) => ({
        id: `t${index}`,
        conceptId: 'c',
        revision: 'r1',
        requiredLevel: 2 as const,
      })),
      [],
    );
    const seven = calculate(
      Array.from({ length: 7 }, (_, index) => ({
        id: `t${index}`,
        conceptId: 'c',
        revision: 'r1',
        requiredLevel: 2 as const,
      })),
      [],
    );

    expect(eight.structure.warnings).toEqual([
      expect.objectContaining({ code: 'target_count_outside_recommended_range', targetCount: 8 }),
    ]);
    expect(eight.structure.blockers).toEqual([]);
    expect(seven.structure.warnings).toEqual([]);
  });
});
describe('calculateLearningState availability', () => {
  it('makes entry concepts available and uses standard unlocks only for learned prerequisites', () => {
    const entry = calculate(
      [{ id: 'entry-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 }],
      [],
    );
    const targets = [
      { id: 'pre-1', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'pre-2', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const exercises = [
      exercise({ id: 'pass-1', targetId: 'pre-1', outcome: 'pass' }),
      exercise({ id: 'pass-2', targetId: 'pre-2', outcome: 'pass', sequence: 2 }),
    ];
    const standard = calculate(targets, exercises, { prerequisites: ['pre'] });
    const opened = calculate(targets, exercises, {
      prerequisites: ['pre'],
      accessRequest: { id: 'open-standard', conceptId: 'c', kind: 'recommendation' },
    });

    expect(entry.projections.availability[0]).toMatchObject({
      conceptId: 'c',
      availability: 'available',
      recommendation: 'standard',
      isOpen: false,
    });
    expect(standard.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'available',
      recommendation: 'standard',
      prerequisites: [{ conceptId: 'pre', learned: true }],
    });
    expect(opened.concessions.accessGranted).toEqual([
      expect.objectContaining({
        requestId: 'open-standard',
        conceptId: 'c',
        mode: 'standard',
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: {
          roadmapVersion: 'roadmap-v1',
          targetRevisions: [{ targetId: 'next-target', revision: 'r1' }],
          prerequisiteIds: ['pre'],
        },
        support: { learnedPrerequisiteIds: ['pre'], relaxedUnlockIds: [] },
        ruleVersion: 'availability-v1',
      }),
    ]);
    expect(opened.concessions.relaxedUnlocks).toEqual([]);
  });

  it('recommends after all distinct targets were attempted and half were historically learned', () => {
    const targets = [
      ...['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({
        id,
        conceptId: 'pre',
        revision: 'r1',
        requiredLevel: 2 as const,
      })),
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const exercises = [
      exercise({ id: 'pass-1', targetId: 'p1', outcome: 'pass' }),
      exercise({ id: 'pass-2', targetId: 'p2', outcome: 'pass', sequence: 2 }),
      exercise({ id: 'pass-3', targetId: 'p3', outcome: 'pass', sequence: 3 }),
      exercise({ id: 'fail-4', targetId: 'p4', outcome: 'fail', sequence: 4 }),
      exercise({ id: 'fail-5', targetId: 'p5', outcome: 'fail', sequence: 5 }),
    ];
    const roadmapInput = roadmap(targets, ['pre']);
    const recommendation = evaluate(roadmapInput, { evidence: exercises, validityEvents: [], pretestOrientations: [] });
    const opened = evaluate(roadmapInput, {
      evidence: exercises,
      validityEvents: [],
      pretestOrientations: [],
      accessRequest: { id: 'open-recommended', conceptId: 'c', kind: 'recommendation' },
    });

    expect(recommendation.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'available_relaxed',
      recommendation: 'relaxed',
      prerequisites: [{
        targetCount: 5,
        attemptedTargetCount: 5,
        learnedTargetCount: 3,
        requiredLearnedTargetCount: 3,
        reason: 'first_pass',
        scope: {
          targetRevisions: [
            { targetId: 'p1', revision: 'r1' },
            { targetId: 'p2', revision: 'r1' },
            { targetId: 'p3', revision: 'r1' },
            { targetId: 'p4', revision: 'r1' },
            { targetId: 'p5', revision: 'r1' },
          ],
        },
        support: {
          attemptedEvidenceIds: ['pass-1', 'pass-2', 'pass-3', 'fail-4', 'fail-5'],
          learnedTargetEvidenceIds: ['pass-1', 'pass-2', 'pass-3'],
          pretestOrientationId: null,
          pretestEvidenceIds: [],
        },
      }],
    });
    expect(recommendation.concessions.accessGranted).toEqual([]);
    expect(recommendation.concessions.relaxedUnlocks).toEqual([]);
    expect(opened.accessRequest).toMatchObject({ granted: true });
    expect(opened.concessions.accessGranted).toEqual([
      expect.objectContaining({
        conceptId: 'c',
        mode: 'relaxed',
        requestId: 'open-recommended',
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: {
          roadmapVersion: 'roadmap-v1',
          targetRevisions: [{ targetId: 'next-target', revision: 'r1' }],
          prerequisiteIds: ['pre'],
        },
        support: {
          learnedPrerequisiteIds: [],
          relaxedUnlockIds: ['open-recommended:pre'],
        },
        ruleVersion: 'availability-v1',
      }),
    ]);
    expect(opened.concessions.relaxedUnlocks).toEqual([
      expect.objectContaining({
        conceptId: 'c',
        prerequisiteId: 'pre',
        reason: 'first_pass',
        targetCount: 5,
        attemptedTargetCount: 5,
        learnedTargetCount: 3,
        requiredLearnedTargetCount: 3,
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: {
          prerequisiteTargetRevisions: [
            { targetId: 'p1', revision: 'r1' },
            { targetId: 'p2', revision: 'r1' },
            { targetId: 'p3', revision: 'r1' },
            { targetId: 'p4', revision: 'r1' },
            { targetId: 'p5', revision: 'r1' },
          ],
        },
        support: {
          attemptedEvidenceIds: ['pass-1', 'pass-2', 'pass-3', 'fail-4', 'fail-5'],
          learnedTargetEvidenceIds: ['pass-1', 'pass-2', 'pass-3'],
          pretestOrientationId: null,
          pretestEvidenceIds: [],
        },
        ruleVersion: 'availability-v1',
      }),
    ]);
  });

  it('does not let an after-clarification attempt support a new first-pass access, until an unaided attempt follows', () => {
    const targets = [
      { id: 'p1', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'p2', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const roadmapInput = roadmap(targets, ['pre']);
    const request = { id: 'open-recommended', conceptId: 'c', kind: 'recommendation' } as const;
    const assisted = [
      exercise({ id: 'pass-1', targetId: 'p1', outcome: 'pass' }),
      exercise({ id: 'clarified-2', targetId: 'p2', outcome: 'pass', afterClarification: true, sequence: 2 }),
    ];
    const blocked = evaluate(roadmapInput, { evidence: assisted, validityEvents: [], pretestOrientations: [], accessRequest: request });

    // The assisted answer still counts as the first real attempt of p2 ...
    expect(blocked.concessions.targetAttempted.map(({ targetId }) => targetId)).toEqual(['p1', 'p2']);
    expect(blocked.projections.targets.find(({ targetId }) => targetId === 'p2')).toMatchObject({ firstAttemptAt: '2026-01-02T03:04:05.000Z' });
    // ... but it supports no new access.
    expect(blocked.accessRequest).toMatchObject({ granted: false, reason: 'not_recommended' });
    expect(blocked.concessions.accessGranted).toEqual([]);
    expect(blocked.concessions.relaxedUnlocks).toEqual([]);

    const state: LearningState = { ...emptyState, targetAttempted: blocked.concessions.targetAttempted, targetStarted: blocked.concessions.targetStarted, targetLearned: blocked.concessions.targetLearned };
    const unaided = [...assisted, exercise({ id: 'fail-2', targetId: 'p2', outcome: 'fail', sequence: 3 })];
    const opened = evaluate(roadmapInput, { evidence: unaided, validityEvents: [], pretestOrientations: [], accessRequest: request }, state);
    expect(opened.accessRequest).toMatchObject({ granted: true });
    expect(opened.concessions.relaxedUnlocks).toEqual([
      expect.objectContaining({
        prerequisiteId: 'pre', reason: 'first_pass', targetCount: 2, attemptedTargetCount: 2, learnedTargetCount: 1,
        support: expect.objectContaining({ attemptedEvidenceIds: ['pass-1', 'fail-2'] }),
      }),
    ]);
  });

  it('does not let a contested attempt support a new first-pass access, until an active attempt follows; history and granted accesses stay (FIXE16)', () => {
    const targets = [
      { id: 'p1', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'p2', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'p3', conceptId: 'pre', revision: 'r1', requiredLevel: 2 as const },
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const roadmapInput = roadmap(targets, ['pre']);
    const request = { id: 'open-recommended', conceptId: 'c', kind: 'recommendation' } as const;
    const contest = { eventId: 'contest-fail-2', evidenceId: 'fail-2', sequence: 3, occurredAt: '2026-01-03T00:00:00.000Z', type: 'contested' as const, reason: 'Ambiguous.' };
    const contested = [
      exercise({ id: 'pass-1', targetId: 'p1', outcome: 'pass' }),
      exercise({ id: 'fail-2', targetId: 'p2', outcome: 'fail', sequence: 2 }),
      exercise({ id: 'pass-3', targetId: 'p3', outcome: 'pass', sequence: 4 }),
    ];
    const blocked = evaluate(roadmapInput, { evidence: contested, validityEvents: [contest], pretestOrientations: [], accessRequest: request });

    // The contested answer stays the first real attempt of p2 in history ...
    expect(blocked.concessions.targetAttempted.map(({ targetId }) => targetId)).toEqual(['p1', 'p2', 'p3']);
    // ... but it supports no new recommendation nor access.
    expect(blocked.projections.availability.find(({ conceptId }) => conceptId === 'c')?.availability).not.toBe('available_relaxed');
    expect(blocked.accessRequest).toMatchObject({ granted: false, reason: 'not_recommended' });
    expect(blocked.concessions.accessGranted).toEqual([]);
    expect(blocked.concessions.relaxedUnlocks).toEqual([]);

    const state: LearningState = { ...emptyState, targetAttempted: blocked.concessions.targetAttempted, targetStarted: blocked.concessions.targetStarted, targetLearned: blocked.concessions.targetLearned };
    const active = [...contested, exercise({ id: 'fail-2b', targetId: 'p2', outcome: 'fail', sequence: 5 })];
    const opened = evaluate(roadmapInput, { evidence: active, validityEvents: [contest], pretestOrientations: [], accessRequest: request }, state);
    expect(opened.accessRequest).toMatchObject({ granted: true });
    expect(opened.concessions.relaxedUnlocks).toEqual([
      expect.objectContaining({ prerequisiteId: 'pre', reason: 'first_pass', support: expect.objectContaining({ attemptedEvidenceIds: ['pass-1', 'fail-2b', 'pass-3'] }) }),
    ]);

    // An access granted before a later contestation of its supporting attempt is kept.
    const grantedState: LearningState = { ...state, accessGranted: opened.concessions.accessGranted, relaxedUnlocks: opened.concessions.relaxedUnlocks };
    const later = evaluate(roadmapInput, { evidence: active, validityEvents: [contest, { ...contest, eventId: 'contest-fail-2b', evidenceId: 'fail-2b', sequence: 6 }], pretestOrientations: [], accessRequest: request }, grantedState);
    // Concessions are cumulative: the recorded ones stay, none is added.
    expect(later.concessions.relaxedUnlocks).toEqual(opened.concessions.relaxedUnlocks);
    expect(later.concessions.accessGranted).toEqual(opened.concessions.accessGranted);
    expect(later.projections.availability.find(({ conceptId }) => conceptId === 'c')?.availability).not.toBe('locked');
  });

  it('checks prerequisites separately and never lets repeated attempts replace missing targets', () => {
    const targets = [
      ...['a1', 'a2', 'a3', 'a4'].map((id) => ({
        id,
        conceptId: 'a',
        revision: 'r1',
        requiredLevel: 2 as const,
      })),
      ...['b1', 'b2', 'b3', 'b4'].map((id) => ({
        id,
        conceptId: 'b',
        revision: 'r1',
        requiredLevel: 2 as const,
      })),
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const exercises = [
      exercise({ id: 'a1-pass', targetId: 'a1', outcome: 'pass' }),
      exercise({ id: 'a2-pass', targetId: 'a2', outcome: 'pass', sequence: 2 }),
      exercise({ id: 'a3-fail', targetId: 'a3', outcome: 'fail', sequence: 3 }),
      exercise({ id: 'a4-fail', targetId: 'a4', outcome: 'fail', sequence: 4 }),
      exercise({ id: 'b1-fail-1', targetId: 'b1', outcome: 'fail', sequence: 5 }),
      exercise({ id: 'b1-fail-2', targetId: 'b1', outcome: 'fail', sequence: 6 }),
      exercise({ id: 'b1-fail-3', targetId: 'b1', outcome: 'fail', sequence: 7 }),
    ];
    const result = calculate(targets, exercises, {
      prerequisites: ['a', 'b'],
      accessRequest: { id: 'premature-recommendation', conceptId: 'c', kind: 'recommendation' },
    });
    const readiness = result.projections.availability.find(({ conceptId }) => conceptId === 'c')!;

    expect(readiness.availability).toBe('locked');
    expect(readiness.recommendation).toBeNull();
    expect(readiness.prerequisites).toEqual([
      expect.objectContaining({
        conceptId: 'a',
        targetCount: 4,
        attemptedTargetCount: 4,
        learnedTargetCount: 2,
        qualifies: true,
      }),
      expect.objectContaining({
        conceptId: 'b',
        targetCount: 4,
        attemptedTargetCount: 1,
        learnedTargetCount: 0,
        qualifies: false,
      }),
    ]);
    expect(result.concessions.targetAttempted.filter(({ targetId }) => targetId.startsWith('b'))).toHaveLength(1);
    expect(result.accessRequest).toEqual({
      requestId: 'premature-recommendation',
      conceptId: 'c',
      granted: false,
      reason: 'not_recommended',
    });
    expect(result.concessions.accessGranted).toEqual([]);
  });

  it('uses only a current pretest orientation as a recommendation signal, without creating evidence', () => {
    const roadmapInput: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'pre', prerequisiteIds: [] },
        { id: 'c', prerequisiteIds: ['pre'] },
        { id: 'd', prerequisiteIds: ['c'] },
        { id: 'support', prerequisiteIds: ['pre'] },
      ],
      targets: [
        { id: 'pre-target', conceptId: 'pre', revision: 'r1', requiredLevel: 2 },
        { id: 'c-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
        { id: 'd-target', conceptId: 'd', revision: 'r1', requiredLevel: 2 },
        { id: 'support-target', conceptId: 'support', revision: 'r1', requiredLevel: 3 },
        { id: 'support-unqueried-target', conceptId: 'support', revision: 'r1', requiredLevel: 3 },
      ],
    };
    const supportResponse = {
      evidenceId: 'orientation-support',
      targetId: 'support-target',
      targetRevision: 'r1',
      response: 'I can explain the support concept.',
      verdict: 'pass' as const,
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const supportOrientation = {
      id: 'support-verified',
      conceptId: 'support',
      origin: 'direct' as const,
      status: 'verified_l2' as const,
      roadmapVersion: 'roadmap-v1',
      targetRevisions: [{ targetId: 'support-target', revision: 'r1' }],
      supportEvidenceIds: ['orientation-support'],
      supportOrientationIds: [],
      supportResponses: [supportResponse],
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const pretestOrientation = {
      id: 'pretest-1',
      conceptId: 'pre',
      origin: 'inferred' as const,
      status: 'presumed_known' as const,
      roadmapVersion: 'roadmap-v1',
      targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
      supportEvidenceIds: ['orientation-support'],
      supportOrientationIds: ['support-verified'],
      supportResponses: [supportResponse],
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const facts: LearningFacts = {
      evidence: [exercise({
        id: 'orientation-support',
        targetId: 'support-target',
        outcome: 'pass',
        response: supportResponse.response,
        answeredAt: supportResponse.occurredAt,
      })],
      validityEvents: [],
      pretestOrientations: [supportOrientation, pretestOrientation],
    };
    const result = evaluate(roadmapInput, facts);
    const opened = evaluate(roadmapInput, {
      ...facts,
      accessRequest: { id: 'pretest-open', conceptId: 'c', kind: 'recommendation' },
    });
    const failResponse = {
      evidenceId: 'direct-fail', targetId: 'pre-target', targetRevision: 'r1',
      response: 'I do not know.', verdict: 'fail' as const, occurredAt: '2025-12-31T00:00:00.000Z',
    };
    const withEarlierDirectFailure = evaluate(roadmapInput, {
      ...facts,
      evidence: [...facts.evidence, exercise({ id: 'direct-fail', targetId: 'pre-target', outcome: 'fail', response: failResponse.response, answeredAt: failResponse.occurredAt })],
      pretestOrientations: [...facts.pretestOrientations, {
        id: 'direct-needs-check', conceptId: 'pre', origin: 'direct', status: 'needs_check',
        roadmapVersion: 'roadmap-v1', targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
        supportEvidenceIds: ['direct-fail'], supportOrientationIds: [], supportResponses: [failResponse],
        occurredAt: '2025-12-31T00:00:00.000Z',
      }],
    });
    expect(withEarlierDirectFailure.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'locked', recommendation: null, prerequisites: [{ knownFromPretest: false }],
    });

    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'available_relaxed',
      recommendation: 'relaxed',
      prerequisites: [{
        conceptId: 'pre',
        knownFromPretest: true,
        reason: 'pretest',
        scope: { targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }] },
        support: {
          attemptedEvidenceIds: [],
          learnedTargetEvidenceIds: [],
          pretestOrientationId: 'pretest-1',
          pretestEvidenceIds: ['orientation-support'],
        },
      }],
    });
    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'd')).toMatchObject({
      availability: 'locked',
      recommendation: null,
    });
    expect(result.projections.targets.find(({ targetId }) => targetId === 'pre-target')?.progress).toBe('unseen');
    expect(result.projections.targets.find(({ targetId }) => targetId === 'support-target')?.progress).toBe('learning');
    expect(result.projections.targets.find(({ targetId }) => targetId === 'support-unqueried-target')?.progress).toBe('unseen');
    expect(result.concessions.targetAttempted.map(({ targetId }) => targetId)).toEqual(['support-target']);
    expect(result.concessions.targetLearned).toEqual([]);
    expect(result.concessions.conceptLearned).toEqual([]);
    expect(opened.concessions.relaxedUnlocks).toEqual([
      expect.objectContaining({
        prerequisiteId: 'pre',
        reason: 'pretest',
        targetCount: 1,
        attemptedTargetCount: 0,
        learnedTargetCount: 0,
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: { prerequisiteTargetRevisions: [{ targetId: 'pre-target', revision: 'r1' }] },
        support: {
          attemptedEvidenceIds: [],
          learnedTargetEvidenceIds: [],
          pretestOrientationId: 'pretest-1',
          pretestEvidenceIds: ['orientation-support'],
        },
        ruleVersion: 'availability-v1',
      }),
    ]);
  });

  it('opens on an explicit request without a threshold, audits each gap and does not recommend successors', () => {
    const roadmapInput: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'p1', prerequisiteIds: [] },
        { id: 'p2', prerequisiteIds: [] },
        { id: 'c', prerequisiteIds: ['p1', 'p2'] },
        { id: 'successor', prerequisiteIds: ['c'] },
      ],
      targets: [
        { id: 'p1-target', conceptId: 'p1', revision: 'r1', requiredLevel: 2 },
        { id: 'p2-target', conceptId: 'p2', revision: 'r1', requiredLevel: 2 },
        { id: 'c-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
        { id: 'successor-target', conceptId: 'successor', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const opened = evaluate(roadmapInput, {
      evidence: [],
      validityEvents: [],
      pretestOrientations: [],
      accessRequest: { id: 'manual-open', conceptId: 'c', kind: 'learner_request' },
    });

    expect(opened.accessRequest).toMatchObject({ granted: true });
    expect(opened.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'available_relaxed',
      recommendation: null,
      isOpen: true,
      gaps: ['p1', 'p2'],
    });
    expect(opened.projections.availability.find(({ conceptId }) => conceptId === 'successor')).toMatchObject({
      availability: 'locked',
      recommendation: null,
    });
    expect(opened.concessions.relaxedUnlocks).toEqual([
      expect.objectContaining({
        prerequisiteId: 'p1',
        reason: 'learner_request',
        targetCount: 1,
        attemptedTargetCount: 0,
        learnedTargetCount: 0,
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: { prerequisiteTargetRevisions: [{ targetId: 'p1-target', revision: 'r1' }] },
        support: {
          attemptedEvidenceIds: [],
          learnedTargetEvidenceIds: [],
          pretestOrientationId: null,
          pretestEvidenceIds: [],
        },
        ruleVersion: 'availability-v1',
      }),
      expect.objectContaining({
        prerequisiteId: 'p2',
        reason: 'learner_request',
        targetCount: 1,
        attemptedTargetCount: 0,
        learnedTargetCount: 0,
        grantedAt: '2026-02-03T04:05:06.000Z',
        roadmapVersion: 'roadmap-v1',
        scope: { prerequisiteTargetRevisions: [{ targetId: 'p2-target', revision: 'r1' }] },
        support: {
          attemptedEvidenceIds: [],
          learnedTargetEvidenceIds: [],
          pretestOrientationId: null,
          pretestEvidenceIds: [],
        },
        ruleVersion: 'availability-v1',
      }),
    ]);
    expect(opened.concessions.targetAttempted).toEqual([]);
    expect(opened.concessions.targetLearned).toEqual([]);

    const recalculated = evaluate(
      {
        ...roadmapInput,
        version: 'roadmap-v2',
        concepts: [
          ...roadmapInput.concepts.map((concept) =>
            concept.id === 'c' ? { ...concept, prerequisiteIds: ['p1', 'p2', 'p3'] } : concept,
          ),
          { id: 'p3', prerequisiteIds: [] },
        ],
        targets: [
          ...roadmapInput.targets,
          { id: 'p3-target', conceptId: 'p3', revision: 'r1', requiredLevel: 2 },
        ],
      },
      { evidence: [], validityEvents: [], pretestOrientations: [] },
      { ...opened.concessions, mastery: opened.projections.mastery, memory: opened.projections.memory },
    );

    expect(recalculated.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'available_relaxed',
      recommendation: null,
      isOpen: true,
      gaps: ['p1', 'p2', 'p3'],
    });
    expect(recalculated.concessions.accessGranted).toHaveLength(1);
    expect(recalculated.concessions.relaxedUnlocks).toHaveLength(2);
  });

  it('rejects stale or unusable pretest orientations for recommendations', () => {
    const targets = [
      { id: 'pre-target', conceptId: 'pre', revision: 'r2', requiredLevel: 2 as const },
      { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 as const },
    ];
    const result = calculate(targets, [], {
      prerequisites: ['pre'],
      pretestOrientations: [{
        id: 'stale-pretest',
        conceptId: 'pre',
        origin: 'direct',
        status: 'verified_l2',
        roadmapVersion: 'roadmap-v1',
        targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
        supportEvidenceIds: ['old-support'],
        supportOrientationIds: [],
        supportResponses: [],
        occurredAt: '2026-01-01T00:00:00.000Z',
      }],
    });

    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'locked',
      recommendation: null,
      prerequisites: [{ knownFromPretest: false, qualifies: false }],
    });
  });
  it('uses the latest pretest classification, including a later incompatible observation', () => {
    const result = calculate(
      [
        { id: 'pre-target', conceptId: 'pre', revision: 'r1', requiredLevel: 2 },
        { id: 'next-target', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
      ],
      [],
      {
        prerequisites: ['pre'],
        pretestOrientations: [
          {
            id: 'known',
            conceptId: 'pre',
            status: 'verified_l2',
            origin: 'direct',
            roadmapVersion: 'roadmap-v1',
            targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
            supportEvidenceIds: ['pass-support'],
            supportOrientationIds: [],
            supportResponses: [],
            occurredAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'needs-check',
            conceptId: 'pre',
            origin: 'direct',
            status: 'needs_check',
            roadmapVersion: 'roadmap-v1',
            targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
            supportOrientationIds: [],
            supportResponses: [],
            supportEvidenceIds: ['fail-support'],
            occurredAt: '2026-01-02T00:00:00.000Z',
          },
        ],
      },
    );

    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'locked',
      recommendation: null,
      prerequisites: [{ knownFromPretest: false, qualifies: false }],
    });
  });
  it('rejects inferred orientations when their direct support is missing', () => {
    const support = {
      evidenceId: 'source-pass',
      targetId: 'c-target',
      targetRevision: 'r1',
      response: 'I can explain the concept.',
      verdict: 'pass' as const,
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const source = {
      id: 'source-orientation',
      conceptId: 'c',
      origin: 'direct' as const,
      status: 'verified_l2' as const,
      roadmapVersion: 'roadmap-v1',
      targetRevisions: [{ targetId: 'c-target', revision: 'r1' }],
      supportEvidenceIds: ['source-pass'],
      supportOrientationIds: [],
      supportResponses: [support],
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const inferred = {
      id: 'inferred-pre',
      conceptId: 'pre',
      origin: 'inferred' as const,
      status: 'presumed_known' as const,
      roadmapVersion: 'roadmap-v1',
      targetRevisions: [{ targetId: 'pre-target', revision: 'r1' }],
      supportEvidenceIds: ['source-pass'],
      supportOrientationIds: ['source-orientation'],
      supportResponses: [support],
      occurredAt: '2026-01-01T00:00:00.000Z',
    };
    const result = calculate(
      [
        { id: 'pre-target', conceptId: 'pre', revision: 'r1', requiredLevel: 2 },
        { id: 'c-target', conceptId: 'c', revision: 'r1', requiredLevel: 3 },
      ],
      [],
      { prerequisites: ['pre'], pretestOrientations: [source, inferred] },
    );

    expect(result.projections.availability.find(({ conceptId }) => conceptId === 'c')).toMatchObject({
      availability: 'locked',
      recommendation: null,
      prerequisites: [{ knownFromPretest: false, qualifies: false }],
    });
    expect(result.projections.targets.every(({ progress }) => progress === 'unseen')).toBe(true);
    expect(result.concessions.targetAttempted).toEqual([]);
    expect(result.concessions.targetLearned).toEqual([]);
  });
});

describe('pretest support from later direct checks', () => {
  it('keeps an inference supported by a newer L3 pass usable for availability, like the L2 pass it replaced', () => {
    const graph: RoadmapStructure = {
      version: 'roadmap-v1',
      concepts: [
        { id: 'b', prerequisiteIds: [] },
        { id: 'a', prerequisiteIds: ['b'] },
        { id: 'c', prerequisiteIds: ['b'] },
      ],
      targets: [
        { id: 'a1', conceptId: 'a', revision: 'r1', requiredLevel: 3 },
        { id: 'b1', conceptId: 'b', revision: 'r1', requiredLevel: 2 },
        { id: 'c1', conceptId: 'c', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const pretestPass = exercise({ id: 'pretest-pass', targetId: 'a1', outcome: 'pass', level: 2, sequence: 1 });
    const laterPass = exercise({ id: 'later-pass', targetId: 'a1', outcome: 'pass', level: 3, sequence: 2 });
    const observe = (evidence: Evidence, source: 'pretest' | 'exercise') => ({
      evidenceId: evidence.id, administrationId: evidence.administrationId, sequence: evidence.sequence, source, targetId: evidence.targetId,
      targetRevision: evidence.targetRevision, level: evidence.level, verdict: evidence.verdict, response: evidence.response,
      observedAt: evidence.answeredAt, validity: 'active' as const, afterClarification: false,
    });
    const now = new Date('2026-02-03T04:05:06.000Z');
    const availabilityOfC = (evidence: Evidence[], responses: ReturnType<typeof observe>[]) => {
      const orientations = classifyPretest({ roadmap: graph, runId: 'run', queriedConceptIds: ['a'], responses, now });
      expect(orientations.find(({ conceptId }) => conceptId === 'b')).toMatchObject({ origin: 'inferred', status: 'presumed_known' });
      return evaluate(graph, { evidence, validityEvents: [], pretestOrientations: orientations })
        .projections.availability.find(({ conceptId }) => conceptId === 'c')!.availability;
    };
    const withL2 = availabilityOfC([pretestPass], [observe(pretestPass, 'pretest')]);
    expect(withL2).toBe('available_relaxed');
    expect(availabilityOfC([pretestPass, laterPass], [observe(pretestPass, 'pretest'), observe(laterPass, 'exercise')])).toBe(withL2);
  });
});

import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import { calculateProgressReading, type ProgressReadingInput, type ReadingObservation } from './progress-reading';
import type { ConceptLearnedConcession, RoadmapStructure, TargetLearnedConcession, TargetStartedConcession } from './progress';

/** The four learning-depth measures of the personal reading (LEARNQA), read as a learner would: value, denominator and breakdown. */

const roadmap = (revision = 'r1'): RoadmapStructure => ({
  version: '3',
  concepts: [{ id: 'joins', prerequisiteIds: [] }, { id: 'sub', prerequisiteIds: [] }],
  targets: [
    { id: 't1', conceptId: 'joins', revision, requiredLevel: 2 },
    { id: 't2', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
    { id: 't3', conceptId: 'sub', revision: 'r1', requiredLevel: 2 },
  ],
});

let sequence = 0;
const observation = (targetId: string, answeredAt: string, overrides: Partial<ReadingObservation> = {}): ReadingObservation => {
  const rating = overrides.rating === undefined ? Rating.Good : overrides.rating;
  return {
    id: `e-${++sequence}`, targetId, targetRevision: 'r1', answeredAt, recordedAt: answeredAt, sequence, afterClarification: false, validity: 'active',
    rating, recallOutcome: rating === Rating.Good ? 'success' : rating === Rating.Again ? 'failure' : 'not_measured', conceptId: null, level: 2, verdict: 'pass',
    assessment: false, exerciseType: 'completion', reviewerVersion: 'rev-1', modelConfigId: 'm1', policyVersion: 'policy-1', engineVersion: 'engine-1', ...overrides,
  };
};

const learned = (targetId: string, evidenceId: string, grantedAt: string, revision = 'r1'): TargetLearnedConcession => ({
  type: 'TargetLearned', targetId, evidenceId, targetRevision: revision, requiredLevel: 2, level: 2, answeredAt: grantedAt, grantedAt,
  scope: { conceptId: 'joins', targetId, targetRevision: revision, requiredLevel: 2 }, support: { evidenceId, sequence: 1 }, ruleVersion: 'p1',
});

const conceptLearned = (conceptId: string, targetIds: string[], grantedAt: string): ConceptLearnedConcession => ({
  type: 'ConceptLearned', conceptId, targetIds, targetRevisions: targetIds.map((targetId) => ({ targetId, revision: 'r1' })), grantedAt,
  scope: { roadmapVersion: '3', targetIds }, support: { targetLearnedEvidenceIds: [] }, ruleVersion: 'p1',
});

const started = (targetId: string, evidenceId: string, occurredAt: string): TargetStartedConcession => ({
  type: 'TargetStarted', targetId, firstEvidenceId: evidenceId, targetRevision: 'r1', occurredAt, ruleVersion: 'p1',
});

/** February 2026: the period of every case, its last instant included. */
const february = { from: '2026-02-01T00:00:00.000Z', to: '2026-02-28T23:59:59.999Z' };

const base = (overrides: Partial<ProgressReadingInput> = {}): ProgressReadingInput => ({
  now: new Date('2026-03-01T00:00:00.000Z'), period: february, domain: 'SQL',
  roadmap: roadmap(), approvedAt: '2025-12-01T00:00:00.000Z', replacedRoadmaps: [], targetStarted: [], targetLearned: [], conceptLearned: [], currentTargets: [], observations: [], fsrs: [], ...overrides,
});

const measure = (input: ProgressReadingInput, id: string) => {
  const found = calculateProgressReading(input).measures.find((entry) => entry.id === id);
  if (!found) throw new Error(`Measure ${id} missing.`);
  return found;
};

describe('level_progress: Profondità', () => {
  it('counts the targets whose highest passed level rose in the period, once each, and breaks them down by level', () => {
    const observations = [
      // t1: level 1 before the period, level 2 inside it.
      observation('t1', '2026-01-10T00:00:00.000Z', { level: 1 }),
      observation('t1', '2026-02-10T00:00:00.000Z', { level: 2 }),
      // t2: level 2 before; level 3 failed once, then passed inside the period.
      observation('t2', '2026-01-12T00:00:00.000Z', { level: 2 }),
      observation('t2', '2026-02-05T00:00:00.000Z', { level: 3, verdict: 'fail', rating: Rating.Again }),
      observation('t2', '2026-02-06T00:00:00.000Z', { level: 3 }),
      // t3: a contested pass does not count.
      observation('t3', '2026-02-07T00:00:00.000Z', { level: 1, validity: 'contested' }),
    ];
    expect(measure(base({ observations }), 'level_progress')).toMatchObject({
      version: 'level-progress-v1', value: 2, denominator: { value: 3 }, sampleSize: 3, unmeasured: { count: 0 },
      breakdown: { noLevel: 1, level1: 0, level2: 1, level3: 1, roseToLevel2: 1, roseToLevel3: 1 },
    });
  });

  it('counts a pass at the last instant of the period and a test-out at its level, but not a pass after a clarification', () => {
    const observations = [
      observation('t1', february.to, { level: 1 }),
      observation('t2', '2026-02-03T00:00:00.000Z', { level: 3, assessment: true }),
      observation('t3', '2026-02-04T00:00:00.000Z', { level: 2, afterClarification: true }),
    ];
    expect(measure(base({ observations }), 'level_progress')).toMatchObject({
      value: 2, breakdown: { noLevel: 1, level1: 1, level2: 0, level3: 1, roseToLevel2: 1, roseToLevel3: 1 },
    });
  });

  it('does not count a pass on an earlier revision of a target a patch revised', () => {
    const observations = [observation('t1', '2026-02-10T00:00:00.000Z', { level: 2, targetRevision: 'r1' })];
    const revised = base({
      roadmap: { ...roadmap('r2'), version: '4' }, observations,
      replacedRoadmaps: [{ roadmap: roadmap('r1'), replacedAt: '2026-02-15T00:00:00.000Z', appliedVersion: 4 }],
    });
    expect(measure(revised, 'level_progress')).toMatchObject({ value: 0, denominator: { value: 3 }, breakdown: { noLevel: 3, roseToLevel2: 0 } });
    // On the revision it was answered on, the same pass is a rise.
    expect(measure(base({ observations }), 'level_progress')).toMatchObject({ value: 1, breakdown: { level2: 1 } });
  });

  it('reads 0 over the targets of the roadmap in a period without evidence', () => {
    expect(measure(base(), 'level_progress')).toMatchObject({
      value: 0, denominator: { value: 3 }, unmeasured: { count: 3 }, breakdown: { noLevel: 3, level1: 0, level2: 0, level3: 0, roseToLevel2: 0, roseToLevel3: 0 },
    });
  });
});

describe('frontier_depth: Frontiera', () => {
  // A → B → C: C needs B, B needs A; D is an independent branch of one concept.
  const chain: RoadmapStructure = {
    version: '5',
    concepts: [{ id: 'A', prerequisiteIds: [] }, { id: 'B', prerequisiteIds: ['A'] }, { id: 'C', prerequisiteIds: ['B'] }],
    targets: [
      { id: 'a1', conceptId: 'A', revision: 'r1', requiredLevel: 2 },
      { id: 'b1', conceptId: 'B', revision: 'r1', requiredLevel: 2 },
      { id: 'c1', conceptId: 'C', revision: 'r1', requiredLevel: 2 },
    ],
  };

  it('reads the deepest concept with a learned target over the deepest concept of the roadmap', () => {
    const a = observation('a1', '2026-01-05T00:00:00.000Z');
    const b = observation('b1', '2026-01-08T00:00:00.000Z');
    const input = base({
      roadmap: chain, observations: [a, b],
      targetStarted: [started('a1', a.id, a.answeredAt), started('b1', b.id, b.answeredAt)],
      targetLearned: [learned('a1', a.id, a.answeredAt), learned('b1', b.id, b.answeredAt)],
      conceptLearned: [conceptLearned('A', ['a1'], a.answeredAt)],
    });
    expect(measure(input, 'frontier_depth')).toMatchObject({
      version: 'frontier-depth-v1', value: 2, denominator: { value: 3 }, unmeasured: { count: 1 }, breakdown: { atStart: 2, conceptsStarted: 2, conceptsLearned: 1 },
    });
  });

  it('moves the frontier when a target of the deepest concept is learned inside the period, its last instant included', () => {
    const a = observation('a1', '2026-01-05T00:00:00.000Z');
    const b = observation('b1', '2026-01-08T00:00:00.000Z');
    const c = observation('c1', february.to);
    const input = base({
      roadmap: chain, observations: [a, b, c],
      targetStarted: [started('a1', a.id, a.answeredAt), started('b1', b.id, b.answeredAt), started('c1', c.id, c.answeredAt)],
      targetLearned: [learned('a1', a.id, a.answeredAt), learned('b1', b.id, b.answeredAt), learned('c1', c.id, c.answeredAt)],
    });
    expect(measure(input, 'frontier_depth')).toMatchObject({ value: 3, denominator: { value: 3 }, breakdown: { atStart: 2, conceptsStarted: 3 } });
  });

  it('reads the longest chain across independent branches of different length', () => {
    const branches: RoadmapStructure = {
      version: '6',
      concepts: [
        { id: 'A', prerequisiteIds: [] }, { id: 'B', prerequisiteIds: ['A'] }, { id: 'C', prerequisiteIds: ['B'] }, { id: 'D', prerequisiteIds: ['C', 'A'] },
        { id: 'X', prerequisiteIds: [] }, { id: 'Y', prerequisiteIds: ['X'] },
      ],
      targets: [
        { id: 'a1', conceptId: 'A', revision: 'r1', requiredLevel: 2 },
        { id: 'd1', conceptId: 'D', revision: 'r1', requiredLevel: 2 },
        { id: 'y1', conceptId: 'Y', revision: 'r1', requiredLevel: 2 },
      ],
    };
    const y = observation('y1', '2026-02-02T00:00:00.000Z');
    const shortBranch = base({ roadmap: branches, observations: [y], targetStarted: [started('y1', y.id, y.answeredAt)], targetLearned: [learned('y1', y.id, y.answeredAt)] });
    // Y is second on its own branch; the longest chain, A → B → C → D, has four concepts.
    expect(measure(shortBranch, 'frontier_depth')).toMatchObject({ value: 2, denominator: { value: 4 }, breakdown: { atStart: 0 } });
    const d = observation('d1', '2026-02-03T00:00:00.000Z');
    const longBranch = base({ roadmap: branches, observations: [y, d], targetLearned: [learned('y1', y.id, y.answeredAt), learned('d1', d.id, d.answeredAt)] });
    expect(measure(longBranch, 'frontier_depth')).toMatchObject({ value: 4, denominator: { value: 4 } });
  });

  it('reads 0 without a learned target', () => {
    const a = observation('a1', '2026-02-05T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again });
    expect(measure(base({ roadmap: chain, observations: [a], targetStarted: [started('a1', a.id, a.answeredAt)] }), 'frontier_depth'))
      .toMatchObject({ value: 0, denominator: { value: 3 }, breakdown: { atStart: 0, conceptsStarted: 1, conceptsLearned: 0 } });
  });
});

describe('first_attempt_success: Riuscita al primo tentativo', () => {
  it('counts the first attempts of the period passed without help, by level', () => {
    const observations = [
      // A pass at the first try.
      observation('t1', '2026-02-02T00:00:00.000Z', { level: 1 }),
      // A fail, then a pass on the same pair: one first attempt, not passed.
      observation('t1', '2026-02-03T00:00:00.000Z', { level: 2, verdict: 'fail', rating: Rating.Again }),
      observation('t1', '2026-02-04T00:00:00.000Z', { level: 2 }),
      // A pass after a clarification: with help.
      observation('t2', '2026-02-05T00:00:00.000Z', { level: 2, afterClarification: true }),
      // «Non lo so»: with help.
      observation('t3', '2026-02-06T00:00:00.000Z', { level: 3, verdict: 'dont_know', rating: null }),
      // Its first attempt is before the period: the later pass is not a first attempt.
      observation('t2', '2026-01-20T00:00:00.000Z', { level: 1, verdict: 'fail', rating: Rating.Again }),
      observation('t2', '2026-02-07T00:00:00.000Z', { level: 1 }),
    ];
    expect(measure(base({ observations }), 'first_attempt_success')).toMatchObject({
      version: 'first-attempt-success-v1', value: 1, denominator: { value: 4 }, sampleSize: 4,
      breakdown: { level1: 1, level1Passed: 1, level2: 2, level2Passed: 0, level3: 1, level3Passed: 0, withHelp: 2 },
    });
  });

  it('skips test-outs, technical failures, earlier revisions and contested answers: the next valid answer is the first attempt', () => {
    const observations = [
      observation('t1', '2026-02-02T00:00:00.000Z', { level: 2, assessment: true }),
      observation('t1', '2026-02-03T00:00:00.000Z', { level: 2, verdict: 'technical_failure', rating: null }),
      observation('t1', '2026-02-04T00:00:00.000Z', { level: 2, verdict: 'fail', rating: Rating.Again, validity: 'contested' }),
      observation('t1', '2026-02-05T00:00:00.000Z', { level: 2 }),
      observation('t2', '2026-02-06T00:00:00.000Z', { level: 2, targetRevision: 'r0' }),
    ];
    expect(measure(base({ observations }), 'first_attempt_success')).toMatchObject({
      value: 1, denominator: { value: 1 }, unmeasured: { count: 1 }, breakdown: { level2: 1, level2Passed: 1, withHelp: 0 },
    });
  });

  it('reads 0 over 0 without first attempts in the period', () => {
    const observations = [observation('t1', '2026-01-20T00:00:00.000Z', { level: 1 }), observation('t1', '2026-02-07T00:00:00.000Z', { level: 1 })];
    expect(measure(base({ observations }), 'first_attempt_success')).toMatchObject({
      value: 0, denominator: { value: 0 }, sampleSize: 0, breakdown: { level1: 0, level1Passed: 0, withHelp: 0 },
    });
  });
});

describe('repeated_recalls: Richiami ripetuti', () => {
  const day = (date: string) => `2026-02-${date}`;
  const recalls = () => {
    const t1 = [observation('t1', day('01T09:00:00.000Z')), observation('t1', day('02T09:00:00.000Z')), observation('t1', day('06T09:00:00.000Z')), observation('t1', day('16T09:00:00.000Z'))];
    // Two answers on the same day as the previous observation: not delayed.
    const t2 = [observation('t2', day('01T08:00:00.000Z')), observation('t2', day('01T10:00:00.000Z')), observation('t2', day('01T15:00:00.000Z'))];
    // A failed delayed recall between two successful ones.
    const t3 = [observation('t3', day('01T08:00:00.000Z')), observation('t3', day('03T08:00:00.000Z')), observation('t3', day('06T08:00:00.000Z'), { verdict: 'fail', rating: Rating.Again }), observation('t3', day('10T08:00:00.000Z'))];
    return { t1, t2, t3 };
  };

  it('splits the learned targets by successful delayed recalls and counts those with three or more', () => {
    const { t1, t2, t3 } = recalls();
    const input = base({
      observations: [...t1, ...t2, ...t3],
      targetLearned: [learned('t1', t1[0]!.id, t1[0]!.answeredAt), learned('t2', t2[0]!.id, t2[0]!.answeredAt), learned('t3', t3[0]!.id, t3[0]!.answeredAt)],
    });
    expect(measure(input, 'repeated_recalls')).toMatchObject({
      version: 'repeated-recalls-v1', value: 1, denominator: { value: 3 }, sampleSize: 3, breakdown: { none: 1, one: 0, two: 1, threeOrMore: 1 },
    });
    // Recalls before the period count; those after its end do not.
    expect(measure({ ...input, period: { from: '2026-02-12T00:00:00.000Z', to: '2026-02-15T23:59:59.999Z' } }, 'repeated_recalls'))
      .toMatchObject({ value: 0, denominator: { value: 3 }, breakdown: { none: 1, one: 0, two: 2, threeOrMore: 0 } });
  });

  it('does not count recalls on an earlier revision of a target a patch revised', () => {
    const { t1 } = recalls();
    const revised = base({
      roadmap: { ...roadmap('r2'), version: '4' }, observations: t1, targetLearned: [learned('t1', t1[0]!.id, t1[0]!.answeredAt)],
      replacedRoadmaps: [{ roadmap: roadmap('r1'), replacedAt: '2026-02-20T00:00:00.000Z', appliedVersion: 4 }],
    });
    expect(measure(revised, 'repeated_recalls')).toMatchObject({ value: 0, denominator: { value: 1 }, breakdown: { none: 1, threeOrMore: 0 } });
  });
});

describe('level_progress with pretest answers', () => {
  it('counts a valid pretest pass at its level, never a contested one, a failed one or one on another revision', () => {
    const pretest = (targetId: string, answeredAt: string, overrides: Partial<ReadingObservation> = {}) => {
      const { id, targetRevision, level, verdict, validity, afterClarification } = observation(targetId, answeredAt, overrides);
      return { id, targetId, targetRevision, answeredAt, level, verdict, validity, afterClarification };
    };
    const pretestAnswers = [
      pretest('t1', '2026-02-02T00:00:00.000Z', { level: 3 }),
      pretest('t2', '2026-02-02T00:00:00.000Z', { level: 2, validity: 'contested' }),
      pretest('t3', '2026-02-02T00:00:00.000Z', { level: 2, verdict: 'fail' }),
      pretest('t3', '2026-02-03T00:00:00.000Z', { level: 1, targetRevision: 'r0' }),
    ];
    expect(measure(base({ pretestAnswers }), 'level_progress')).toMatchObject({
      value: 1, denominator: { value: 3 }, unmeasured: { count: 0 }, breakdown: { noLevel: 2, level3: 1, roseToLevel2: 1, roseToLevel3: 1 },
    });
    // The other measures do not read them: no first attempt.
    expect(measure(base({ pretestAnswers }), 'first_attempt_success')).toMatchObject({ value: 0, denominator: { value: 0 } });
  });
});

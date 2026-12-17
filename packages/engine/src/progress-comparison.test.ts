import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import { compareProgressReadings } from './progress-comparison';
import { calculateProgressReading, MEASURE_DEFINITIONS, type ProgressReadingInput, type ReadingObservation } from './progress-reading';
import type { RoadmapStructure, TargetLearnedConcession } from './progress';

const before: RoadmapStructure = {
  version: '1',
  concepts: [{ id: 'joins', prerequisiteIds: [] }],
  targets: [{ id: 't1', conceptId: 'joins', revision: '1', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: '1', requiredLevel: 2 }],
};
// A patch on 2026-01-20: t1 to a new revision at level 3, a new target n1.
const after: RoadmapStructure = {
  version: '2',
  concepts: [{ id: 'joins', prerequisiteIds: [] }, { id: 'new', prerequisiteIds: [] }],
  targets: [{ id: 't1', conceptId: 'joins', revision: '2', requiredLevel: 3 }, { id: 't2', conceptId: 'joins', revision: '1', requiredLevel: 2 }, { id: 'n1', conceptId: 'new', revision: '1', requiredLevel: 2 }],
};

let sequence = 0;
const observation = (targetId: string, answeredAt: string, overrides: Partial<ReadingObservation> = {}): ReadingObservation => ({
  id: `e-${++sequence}`, targetId, targetRevision: '1', answeredAt, recordedAt: answeredAt, sequence, answerSequence: sequence, afterClarification: false, validity: 'active',
  rating: Rating.Good, recallOutcome: 'success', conceptId: 'joins', level: 2, verdict: 'pass', assessment: false, exerciseType: 'completion',
  reviewerVersion: 'rev-1', modelConfigId: 'm1', policyVersion: 'policy-1', engineVersion: 'engine-1', ...overrides,
});
const learned = (targetId: string, evidenceId: string, grantedAt: string): TargetLearnedConcession => ({
  type: 'TargetLearned', targetId, evidenceId, targetRevision: '1', requiredLevel: 2, level: 2, answeredAt: grantedAt, grantedAt,
  scope: { conceptId: 'joins', targetId, targetRevision: '1', requiredLevel: 2 }, support: { evidenceId, sequence: 1 }, ruleVersion: 'p1',
});

const first = observation('t1', '2026-01-02T10:00:00.000Z');
const recall = observation('t1', '2026-01-09T10:00:00.000Z');
const choice = observation('t2', '2026-01-25T10:00:00.000Z', { exerciseType: 'multiple_choice', rating: null, recallOutcome: 'not_measured' });
const input: ProgressReadingInput = {
  now: new Date('2026-02-01T00:00:00.000Z'), period: { from: '2026-01-01T00:00:00.000Z', to: '2026-01-15T00:00:00.000Z' }, domain: 'Join',
  roadmap: after, approvedAt: '2026-01-01T00:00:00.000Z', replacedRoadmaps: [{ roadmap: before, replacedAt: '2026-01-20T00:00:00.000Z', appliedVersion: 2 }],
  targetStarted: [], targetLearned: [learned('t1', first.id, first.answeredAt)], conceptLearned: [],
  currentTargets: [{ targetId: 't1', progress: 'learned', needsVerification: true }], observations: [first, recall, choice], fsrs: [],
};
const firstPeriod = calculateProgressReading(input);
const secondPeriod = calculateProgressReading({ ...input, period: { from: '2026-01-21T00:00:00.000Z', to: '2026-01-31T00:00:00.000Z' } });

describe('compareProgressReadings', () => {
  it('declares the revision, level, perimeter and exercise type that make two periods of a project not directly comparable', () => {
    const { comparability } = compareProgressReadings(firstPeriod, secondPeriod);
    expect(comparability.directlyComparable).toBe(false);
    expect(comparability.differences.map(({ dimension }) => dimension).sort()).toEqual(['exerciseType', 'perimeter', 'requiredLevel', 'revision']);
    const of = (dimension: string) => comparability.differences.find((difference) => difference.dimension === dimension)!;
    expect(of('revision')).toMatchObject({ first: ['t1 revisione 1'], second: ['t1 revisione 2'] });
    expect(of('requiredLevel')).toMatchObject({ first: ['t1 livello 2'], second: ['t1 livello 3'] });
    expect(of('perimeter')).toMatchObject({ first: [], second: ['n1'] });
    expect(of('exerciseType')).toMatchObject({ first: ['completion'], second: ['multiple_choice'] });
    // Each difference is told in words that name only its own dimension.
    expect(of('revision').text).not.toMatch(/livello|perimetro/i);
    expect(of('requiredLevel').text).not.toMatch(/revisione|perimetro/i);
    expect(of('perimeter').text).not.toMatch(/revisione|livello/i);
  });

  it('reads speed and recall of each period together, from the readings, and stays descriptive', () => {
    const result = compareProgressReadings(firstPeriod, secondPeriod);
    expect(result.readTogether[0].recall.windows.find(({ days }) => days === 7)).toMatchObject({ status: 'assessable', successes: 1, failures: 0, denominator: 1 });
    expect(result.readTogether[0].velocity.firstMilestones).toBe(firstPeriod.velocity.firstMilestone.completed.firstMilestones);
    expect(result.readTogether[1].recall.windows.every(({ status }) => status === 'not_assessable')).toBe(true);
    expect(result.interpretation).toMatch(/descrittiv/);
    expect(result.interpretation).toMatch(/non dimostrano cause e non costituiscono una certificazione/);
    // Descriptive words only: no judgement of progress.
    expect(result.interpretation).not.toMatch(/progress/i);
    // A later contest or deletion changes the counts of a closed period: the comparison says it every time.
    expect(result.interpretation).toContain('I conteggi di ogni periodo riflettono le evidenze valide oggi');
  });

  it('a period compared with itself in another context is directly comparable; another domain, another definition or another Reviewer is declared', () => {
    expect(compareProgressReadings(firstPeriod, firstPeriod, { sameProject: false }).comparability).toEqual({ directlyComparable: true, differences: [] });
    const otherDomain = calculateProgressReading({ ...input, domain: 'Statistica' });
    expect(compareProgressReadings(firstPeriod, otherDomain, { sameProject: false }).comparability.differences).toEqual([
      { dimension: 'domain', first: ['Join'], second: ['Statistica'], text: 'Dominio diverso: «Join» nel primo periodo, «Statistica» nel secondo.' },
    ]);
    const v2 = MEASURE_DEFINITIONS.map((definition) => definition.id === 'observed_recall' ? { ...definition, version: 'observed-recall-v2' } : definition);
    const newDefinition = calculateProgressReading({ ...input, definitions: v2 });
    expect(compareProgressReadings(firstPeriod, newDefinition, { sameProject: false }).comparability.differences).toMatchObject([
      { dimension: 'measureVersion', first: ['observed_recall observed-recall-v1'], second: ['observed_recall observed-recall-v2'] },
    ]);
    const newReviewer = calculateProgressReading({ ...input, observations: [first, { ...recall, reviewerVersion: 'rev-2' }, choice] });
    expect(compareProgressReadings(firstPeriod, newReviewer, { sameProject: false }).comparability.differences).toMatchObject([
      { dimension: 'reviewerVersion', first: ['rev-1'], second: ['rev-1', 'rev-2'] },
    ]);
  });

  it('declares overlapping periods of one project, the level of the exercises and the configuration of every producing role', () => {
    const self = compareProgressReadings(firstPeriod, firstPeriod).comparability;
    expect(self.directlyComparable).toBe(false);
    expect(self.differences).toMatchObject([{ dimension: 'overlap', text: 'Periodi sovrapposti dal 2026-01-01 al 2026-01-15: gli stessi fatti contano in entrambi.' }]);
    const harder = calculateProgressReading({ ...input, observations: [first, { ...recall, level: 3 }, choice] });
    expect(compareProgressReadings(firstPeriod, harder, { sameProject: false }).comparability.differences).toMatchObject([
      { dimension: 'exerciseLevel', first: ['2'], second: ['2', '3'] },
    ]);
    const newGenerator = calculateProgressReading({ ...input, observations: [first, { ...recall, producerConfigIds: ['generator-2', null] }, choice] });
    expect(compareProgressReadings(firstPeriod, newGenerator, { sameProject: false }).comparability.differences).toMatchObject([
      { dimension: 'modelConfig', first: ['m1'], second: ['generator-2', 'm1'] },
    ]);
    const onFirstPolicy = calculateProgressReading({ ...input, observations: [{ ...first, memoryPolicyVersion: 'fsrs-v1' }, recall, choice] });
    const migrated = calculateProgressReading({ ...input, observations: [{ ...first, memoryPolicyVersion: 'fsrs-v1' }, { ...recall, memoryPolicyVersion: 'fsrs-v2' }, choice] });
    expect(compareProgressReadings(onFirstPolicy, migrated, { sameProject: false }).comparability.differences).toMatchObject([
      { dimension: 'memoryPolicyVersion', first: ['fsrs-v1'], second: ['fsrs-v1', 'fsrs-v2'] },
    ]);
  });

  it('a period without observations declares no versions of its own, only that no exercise was observed', () => {
    const empty = calculateProgressReading({ ...input, period: { from: '2026-01-10T00:00:00.000Z', to: '2026-01-12T00:00:00.000Z' } });
    expect(compareProgressReadings(firstPeriod, empty).comparability.differences.map(({ dimension }) => dimension)).toEqual(['overlap', 'exerciseType', 'exerciseLevel']);
  });
});

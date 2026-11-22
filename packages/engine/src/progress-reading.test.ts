import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import { calculateProgressReading, MEASURE_DEFINITIONS, type MeasureDefinition, type ProgressReadingInput, type ReadingObservation } from './progress-reading';
import type { ConceptLearnedConcession, RoadmapStructure, TargetLearnedConcession } from './progress';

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
/** The recall outcome persisted on the evidence goes with its rating, as E05 derives them. */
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

const base = (overrides: Partial<ProgressReadingInput> = {}): ProgressReadingInput => ({
  now: new Date('2026-03-01T00:00:00.000Z'), period: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' }, domain: 'SQL',
  roadmap: roadmap(), replacedRoadmaps: [], targetLearned: [], conceptLearned: [], currentTargets: [], observations: [], fsrs: [], ...overrides,
});

const january = { from: '2026-01-01T00:00:00.000Z', to: '2026-01-31T23:59:59.999Z' };

const measure = (reading: ReturnType<typeof calculateProgressReading>, id: string) => reading.measures.find((entry) => entry.id === id)!;

describe('calculateProgressReading', () => {
  it('splits first-time learning by path and pretest, counts reconfirmations apart and keeps history across a revision', () => {
    const path = observation('t1', '2026-01-10T00:00:00.000Z');
    const pretest = observation('t2', '2026-01-02T00:00:00.000Z', { assessment: true });
    const reconfirm = observation('t1', '2026-02-10T00:00:00.000Z', { targetRevision: 'r2' });
    const reading = calculateProgressReading(base({
      roadmap: roadmap('r2'),
      targetLearned: [learned('t1', path.id, '2026-01-10T00:00:00.000Z'), learned('t2', pretest.id, '2026-01-02T00:00:00.000Z')],
      currentTargets: [{ targetId: 't1', progress: 'learned', needsVerification: false }, { targetId: 't2', progress: 'learned', needsVerification: false }],
      observations: [pretest, path, reconfirm],
    }));
    expect(measure(reading, 'learned_targets')).toMatchObject({ value: 2, breakdown: { path: 1, demonstrated: 1, total: 2 }, denominator: { value: 3 }, unmeasured: { count: 1 } });
    // The reconfirmation is not a new learned target.
    expect(measure(reading, 'reconfirmations')).toMatchObject({ value: 1, denominator: { value: 1 }, unmeasured: { count: 0 } });
    expect(reading.history.targets.map(({ targetId }) => targetId)).toEqual(['t2', 't1']);

    // Before the reconfirmation the new revision changes current mastery, not history.
    const pending = calculateProgressReading(base({
      roadmap: roadmap('r2'), targetLearned: [learned('t1', path.id, '2026-01-10T00:00:00.000Z')],
      currentTargets: [{ targetId: 't1', progress: 'learned', needsVerification: true }], observations: [path],
    }));
    expect(pending.currentMastery.find(({ targetId }) => targetId === 't1')).toMatchObject({ revision: 'r2', state: 'to_reconfirm' });
    expect(pending.history.targets).toHaveLength(1);
    expect(measure(pending, 'reconfirmations')).toMatchObject({ value: 0, unmeasured: { count: 1 } });
  });

  it('counts observed recall only for delayed successful recalls on the current revision, apart from FSRS', () => {
    const first = observation('t1', '2026-01-10T00:00:00.000Z');
    const sameDay = observation('t2', '2026-01-10T00:00:00.000Z');
    const sameDayAgain = observation('t2', '2026-01-10T05:00:00.000Z');
    const recall = observation('t1', '2026-01-15T00:00:00.000Z');
    const reading = calculateProgressReading(base({
      targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z'), learned('t2', sameDay.id, '2026-01-10T00:00:00.000Z')],
      observations: [first, sameDay, sameDayAgain, recall],
      fsrs: [{ targetId: 't1', targetRevision: 'r1', status: 'scheduled', dueAt: '2026-02-01T00:00:00.000Z' }],
    }));
    expect(reading.observedRecall.targetIds).toEqual(['t1']);
    expect(reading.observedRecall.byConcept.find(({ conceptId }) => conceptId === 'joins')).toMatchObject({ learnedTargets: 2, verifiedTargets: [{ targetId: 't1', success: true }], partial: true });
    expect(measure(reading, 'observed_recall')).toMatchObject({ value: 1, denominator: { value: 2 }, sampleSize: 1, unmeasured: { count: 1 } });
    expect(reading.fsrs).toEqual([{ targetId: 't1', targetRevision: 'r1', status: 'scheduled', dueAt: '2026-02-01T00:00:00.000Z' }]);

    // After a new revision the old recall stays in the history, not in the current count.
    const revised = calculateProgressReading(base({ roadmap: roadmap('r2'), targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z')], observations: [first, recall] }));
    expect(revised.observedRecall.targetIds).toEqual([]);
    expect(revised.observedRecall.earlierRevisions.map(({ evidenceId }) => evidenceId)).toEqual([recall.id]);
  });

  it('follows validity: contested, after-clarification and unrated answers are not recalls, a missing grade is no success', () => {
    const first = observation('t1', '2026-01-10T00:00:00.000Z');
    const reading = calculateProgressReading(base({
      targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z')],
      observations: [first,
        observation('t1', '2026-01-12T00:00:00.000Z', { validity: 'contested' }),
        observation('t1', '2026-01-13T00:00:00.000Z', { afterClarification: true }),
        observation('t1', '2026-01-14T00:00:00.000Z', { rating: null, level: 1 })],
    }));
    expect(reading.observedRecall.targetIds).toEqual([]);
    expect(measure(reading, 'observed_recall')).toMatchObject({ value: 0, sampleSize: 0, unmeasured: { count: 1 }, breakdown: { failed: 0 } });
    const failed = calculateProgressReading(base({ targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z')], observations: [first, observation('t1', '2026-01-14T00:00:00.000Z', { rating: Rating.Again })] }));
    expect(measure(failed, 'observed_recall')).toMatchObject({ value: 0, sampleSize: 1, unmeasured: { count: 0 }, breakdown: { failed: 1 } });
  });

  it('declares every measure with its version and context; a new definition marks the never-collected period without rewriting the old one', () => {
    const before = JSON.stringify(MEASURE_DEFINITIONS);
    const reading = calculateProgressReading(base({ observations: [observation('t1', '2026-01-10T00:00:00.000Z')] }));
    for (const entry of reading.measures) {
      expect(entry).toMatchObject({ version: expect.any(String), introducedAt: expect.any(String), definition: expect.any(String), sampleSize: expect.any(Number) });
      expect(entry.context).toMatchObject({ domain: 'SQL', roadmapVersions: ['3'], exerciseTypes: ['completion'], reviewerVersions: ['rev-1'], policyVersions: ['policy-1'], modelConfigIds: ['m1'] });
      expect(entry.context.targetRevisions).toContainEqual({ targetId: 't1', revision: 'r1', requiredLevel: 2 });
      expect(entry.period).toMatchObject({ measurableFrom: '2026-01-01T00:00:00.000Z', neverCollectedBefore: false });
    }
    const v2: MeasureDefinition = { ...MEASURE_DEFINITIONS.find(({ id }) => id === 'observed_recall')!, version: 'observed-recall-v2', introducedAt: '2026-02-01T00:00:00.000Z', collectedSince: '2026-02-01T00:00:00.000Z' };
    const first = observation('t1', '2026-01-10T00:00:00.000Z');
    const recall = observation('t1', '2026-01-15T00:00:00.000Z');
    const input = base({ targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z')], observations: [first, recall] });
    const old = measure(calculateProgressReading(input), 'observed_recall');
    const next = calculateProgressReading({ ...input, definitions: [v2] }).measures[0]!;
    expect(old).toMatchObject({ version: 'observed-recall-v1', value: 1, period: { neverCollectedBefore: false } });
    // The January recall predates what v2 reads: not reconstructed, and the period says so.
    expect(next).toMatchObject({ version: 'observed-recall-v2', value: 0, period: { measurableFrom: '2026-02-01T00:00:00.000Z', neverCollectedBefore: true } });
    expect(JSON.stringify(MEASURE_DEFINITIONS)).toBe(before);
    expect(Object.isFrozen(MEASURE_DEFINITIONS)).toBe(true);
  });
});

// Review of I03 (reviews/I03.md): a period reads its own facts, on the population of its own roadmap versions.
describe('calculateProgressReading over a period (FIXI03)', () => {
  it('selects the recalls inside the window before taking the last one: a later recall never rewrites a closed period', () => {
    const first = observation('t1', '2026-01-01T00:00:00.000Z');
    const recall = observation('t1', '2026-01-10T00:00:00.000Z');
    const input = base({ period: january, targetLearned: [learned('t1', first.id, '2026-01-01T00:00:00.000Z')], observations: [first, recall] });
    const before = calculateProgressReading(input);
    expect(measure(before, 'observed_recall')).toMatchObject({ value: 1, denominator: { value: 1 }, sampleSize: 1, unmeasured: { count: 0 }, breakdown: { failed: 0 } });
    const after = calculateProgressReading({ ...input, observations: [first, recall, observation('t1', '2026-02-10T00:00:00.000Z', { rating: Rating.Again, verdict: 'fail' })] });
    expect(after.measures).toEqual(before.measures);
    expect(after.observedRecall).toEqual(before.observedRecall);

    // A recall only in February leaves January unmeasured, not measured.
    const onlyFebruary = calculateProgressReading({ ...input, observations: [first, observation('t1', '2026-02-10T00:00:00.000Z')] });
    expect(measure(onlyFebruary, 'observed_recall')).toMatchObject({ value: 0, sampleSize: 0, unmeasured: { count: 1 }, breakdown: { failed: 0 } });
  });

  it('a definition collected after the only recall has no sample: the learned target is unmeasured, not failed', () => {
    const v2: MeasureDefinition = { ...MEASURE_DEFINITIONS.find(({ id }) => id === 'observed_recall')!, version: 'observed-recall-v2', introducedAt: '2026-02-01T00:00:00.000Z', collectedSince: '2026-02-01T00:00:00.000Z' };
    const first = observation('t1', '2026-01-10T00:00:00.000Z');
    const recall = observation('t1', '2026-01-15T00:00:00.000Z', { rating: Rating.Again, verdict: 'fail' });
    const reading = calculateProgressReading(base({ targetLearned: [learned('t1', first.id, '2026-01-10T00:00:00.000Z')], observations: [first, recall], definitions: [v2] }));
    expect(reading.measures[0]).toMatchObject({ value: 0, denominator: { value: 1 }, sampleSize: 0, unmeasured: { count: 1 }, breakdown: { failed: 0 }, period: { neverCollectedBefore: true } });
  });

  it('counts recalls only on learned targets, the population of the denominator; recalls on targets not learned stay apart', () => {
    const levels: RoadmapStructure = { version: '3', concepts: roadmap().concepts, targets: [
      { id: 't1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 },
      { id: 't2', conceptId: 'sub', revision: 'r1', requiredLevel: 3 },
      { id: 't3', conceptId: 'sub', revision: 'r1', requiredLevel: 3 },
    ] };
    const first = observation('t1', '2026-01-02T00:00:00.000Z');
    const reading = calculateProgressReading(base({
      roadmap: levels, targetLearned: [learned('t1', first.id, '2026-01-02T00:00:00.000Z')],
      observations: [first, observation('t1', '2026-01-10T00:00:00.000Z'),
        // Two delayed L2 answers on L3 targets: rated, but the targets are not learned.
        observation('t2', '2026-01-05T00:00:00.000Z'), observation('t2', '2026-01-12T00:00:00.000Z', { rating: Rating.Again, verdict: 'fail' }),
        observation('t3', '2026-01-05T00:00:00.000Z'), observation('t3', '2026-01-12T00:00:00.000Z')],
    }));
    expect(measure(reading, 'observed_recall')).toMatchObject({ value: 1, denominator: { value: 1 }, sampleSize: 1, unmeasured: { count: 0 }, breakdown: { failed: 0, notLearned: 2 } });
    expect(reading.observedRecall.targetIds).toEqual(['t1']);
    expect(reading.observedRecall.byConcept).toEqual([
      { conceptId: 'joins', learnedTargets: 1, verifiedTargets: [{ targetId: 't1', success: true, at: '2026-01-10T00:00:00.000Z' }], partial: false },
      { conceptId: 'sub', learnedTargets: 0, verifiedTargets: [], partial: false },
    ]);
    expect(reading.observedRecall.notLearned).toEqual([{ targetId: 't2', success: false, at: '2026-01-12T00:00:00.000Z' }, { targetId: 't3', success: true, at: '2026-01-12T00:00:00.000Z' }]);
  });

  it('a closed period keeps the population and context of the roadmap versions in force then; the current roadmap drives current mastery', () => {
    const full = roadmap();
    const removed: RoadmapStructure = { version: '4', concepts: [{ id: 'joins', prerequisiteIds: [] }], targets: full.targets.filter(({ conceptId }) => conceptId === 'joins') };
    const added: RoadmapStructure = { version: '5', concepts: [...removed.concepts, { id: 'window', prerequisiteIds: [] }], targets: [...removed.targets, { id: 't4', conceptId: 'window', revision: 'r1', requiredLevel: 2 }] };
    const joins = observation('t1', '2026-01-10T00:00:00.000Z');
    const sub = observation('t3', '2026-01-12T00:00:00.000Z');
    const facts = {
      targetLearned: [learned('t1', joins.id, '2026-01-10T00:00:00.000Z'), learned('t3', sub.id, '2026-01-12T00:00:00.000Z')],
      conceptLearned: [conceptLearned('sub', ['t3'], '2026-01-12T00:00:00.000Z')], observations: [joins, sub],
    };
    const closed = calculateProgressReading(base({ period: january, ...facts }));
    expect(measure(closed, 'learned_targets')).toMatchObject({ value: 2, denominator: { value: 3 }, unmeasured: { count: 1 }, breakdown: { path: 2, demonstrated: 0, total: 2 } });
    expect(measure(closed, 'learned_concepts')).toMatchObject({ value: 1, denominator: { value: 2 }, unmeasured: { count: 0 } });

    // February removes the concept «sub», then adds «window»: January reads the same.
    const afterRemove = calculateProgressReading(base({ period: january, roadmap: removed, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z' }], ...facts }));
    const afterAdd = calculateProgressReading(base({ period: january, roadmap: added, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z' }, { roadmap: removed, replacedAt: '2026-02-20T00:00:00.000Z' }], ...facts }));
    for (const later of [afterRemove, afterAdd]) {
      expect(later.measures).toEqual(closed.measures);
      expect(later.observedRecall).toEqual(closed.observedRecall);
    }
    expect(measure(afterAdd, 'learned_targets').context).toMatchObject({ roadmapVersions: ['3'], targetRevisions: full.targets.map(({ id, revision, requiredLevel }) => ({ targetId: id, revision, requiredLevel })) });
    // The current roadmap is the separate coverage: current mastery.
    expect(afterAdd.currentMastery.map(({ targetId }) => targetId)).toEqual(['t1', 't2', 't4']);

    // A period across the removal counts every target in force during it.
    const across = calculateProgressReading(base({ period: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' }, roadmap: removed, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z' }], ...facts }));
    expect(measure(across, 'learned_targets')).toMatchObject({ value: 2, denominator: { value: 3 } });
    expect(measure(across, 'learned_concepts')).toMatchObject({ value: 1, denominator: { value: 2 } });
    expect(measure(across, 'learned_targets').context.roadmapVersions).toEqual(['3', '4']);
  });

  it('a revision after a closed period leaves its recall and reconfirmations as they were at its end', () => {
    const first = observation('t1', '2026-01-02T00:00:00.000Z');
    const recall = observation('t1', '2026-01-10T00:00:00.000Z');
    const facts = { targetLearned: [learned('t1', first.id, '2026-01-02T00:00:00.000Z')], observations: [first, recall] };
    const closed = calculateProgressReading(base({ period: january, ...facts }));
    expect(measure(closed, 'observed_recall')).toMatchObject({ value: 1, denominator: { value: 1 }, sampleSize: 1 });
    expect(measure(closed, 'reconfirmations')).toMatchObject({ value: 0, denominator: { value: 0 } });
    const revised = calculateProgressReading(base({
      period: january, roadmap: roadmap('r2'), replacedRoadmaps: [{ roadmap: roadmap(), replacedAt: '2026-02-05T00:00:00.000Z' }],
      currentTargets: [{ targetId: 't1', progress: 'learned', needsVerification: true }], ...facts,
    }));
    expect(revised.measures).toEqual(closed.measures);
    expect(revised.observedRecall).toEqual(closed.observedRecall);
    expect(revised.currentMastery[0]).toMatchObject({ targetId: 't1', revision: 'r2', state: 'to_reconfirm' });
  });
});

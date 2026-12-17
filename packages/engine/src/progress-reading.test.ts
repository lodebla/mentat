import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import { calculateProgressReading, MEASURE_DEFINITIONS, UnsupportedPeriodError, type MeasureDefinition, type ProgressReadingInput, type ReadingObservation } from './progress-reading';
import type { ConceptLearnedConcession, RoadmapStructure, TargetLearnedConcession, TargetStartedConcession } from './progress';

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
    id: `e-${++sequence}`, targetId, targetRevision: 'r1', answeredAt, recordedAt: answeredAt, sequence, answerSequence: sequence, afterClarification: false, validity: 'active',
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

const started = (targetId: string, evidenceId: string, occurredAt: string, revision = 'r1'): TargetStartedConcession => ({
  type: 'TargetStarted', targetId, firstEvidenceId: evidenceId, targetRevision: revision, occurredAt, ruleVersion: 'p1',
});

const base = (overrides: Partial<ProgressReadingInput> = {}): ProgressReadingInput => ({
  now: new Date('2026-03-01T00:00:00.000Z'), period: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' }, domain: 'SQL',
  roadmap: roadmap(), approvedAt: '2025-12-01T00:00:00.000Z', replacedRoadmaps: [], targetStarted: [], targetLearned: [], conceptLearned: [], currentTargets: [], observations: [], fsrs: [], ...overrides,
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
    const afterRemove = calculateProgressReading(base({ period: january, roadmap: removed, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z', appliedVersion: 4 }], ...facts }));
    const afterAdd = calculateProgressReading(base({ period: january, roadmap: added, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z', appliedVersion: 4 }, { roadmap: removed, replacedAt: '2026-02-20T00:00:00.000Z', appliedVersion: 5 }], ...facts }));
    for (const later of [afterRemove, afterAdd]) {
      expect(later.measures).toEqual(closed.measures);
      expect(later.observedRecall).toEqual(closed.observedRecall);
    }
    expect(measure(afterAdd, 'learned_targets').context).toMatchObject({ roadmapVersions: ['3'], targetRevisions: full.targets.map(({ id, revision, requiredLevel }) => ({ targetId: id, revision, requiredLevel })) });
    // The current roadmap is the separate coverage: current mastery.
    expect(afterAdd.currentMastery.map(({ targetId }) => targetId)).toEqual(['t1', 't2', 't4']);

    // A period across the removal counts every target in force during it.
    const across = calculateProgressReading(base({ period: { from: '2026-01-01T00:00:00.000Z', to: '2026-03-01T00:00:00.000Z' }, roadmap: removed, replacedRoadmaps: [{ roadmap: full, replacedAt: '2026-02-05T00:00:00.000Z', appliedVersion: 4 }], ...facts }));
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
      period: january, roadmap: roadmap('r2'), replacedRoadmaps: [{ roadmap: roadmap(), replacedAt: '2026-02-05T00:00:00.000Z', appliedVersion: 4 }],
      currentTargets: [{ targetId: 't1', progress: 'learned', needsVerification: true }], ...facts,
    }));
    expect(revised.measures).toEqual(closed.measures);
    expect(revised.observedRecall).toEqual(closed.observedRecall);
    expect(revised.currentMastery[0]).toMatchObject({ targetId: 't1', revision: 'r2', state: 'to_reconfirm' });
  });
});

describe('calculateProgressReading on the roadmap history (FIX2I03)', () => {
  const pair = (left: string, right: string): RoadmapStructure => ({
    version: '3', concepts: [{ id: left, prerequisiteIds: [] }, { id: right, prerequisiteIds: [] }],
    targets: [{ id: 't1', conceptId: left, revision: 'r1', requiredLevel: 2 }, { id: 't2', conceptId: right, revision: 'r1', requiredLevel: 2 }],
  });

  it('two patches confirmed at the same instant: before it the first version, across it the first and the last, never the empty one between', () => {
    const first = roadmap();
    const between: RoadmapStructure = { version: '4', concepts: [...first.concepts, { id: 'tmp', prerequisiteIds: [] }], targets: [...first.targets, { id: 't9', conceptId: 'tmp', revision: 'r1', requiredLevel: 2 }] };
    const last: RoadmapStructure = { ...first, version: '5' };
    const at = '2026-02-05T00:00:00.000Z';
    // Listed in any order: the version each patch applied orders two patches of the same instant.
    const replacedRoadmaps = [{ roadmap: between, replacedAt: at, appliedVersion: 5 }, { roadmap: first, replacedAt: at, appliedVersion: 4 }];
    const before = calculateProgressReading(base({ period: january, roadmap: last, replacedRoadmaps }));
    expect(measure(before, 'learned_targets')).toMatchObject({ denominator: { value: 3 } });
    expect(measure(before, 'learned_targets').context.roadmapVersions).toEqual(['3']);
    const across = calculateProgressReading(base({ roadmap: last, replacedRoadmaps }));
    expect(measure(across, 'learned_targets')).toMatchObject({ denominator: { value: 3 } });
    expect(measure(across, 'learned_concepts')).toMatchObject({ denominator: { value: 2 } });
    expect(measure(across, 'learned_targets').context.roadmapVersions).toEqual(['3', '5']);
  });

  it('an attempt after a split touches the concept the target moved to, not the archived one; an earlier attempt is inherited', () => {
    const source: RoadmapStructure = { version: '3', concepts: [{ id: 'joins', prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 }, { id: 't2', conceptId: 'joins', revision: 'r1', requiredLevel: 2 }] };
    const split = { ...pair('left', 'right'), version: '4' };
    const history = { roadmap: split, replacedRoadmaps: [{ roadmap: source, replacedAt: '2026-01-15T00:00:00.000Z', appliedVersion: 4 }] };
    const after = observation('t1', '2026-01-20T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again });
    const reading = calculateProgressReading(base({ period: january, ...history, observations: [after], targetStarted: [started('t1', after.id, after.answeredAt)] }));
    // Three concepts in force: the archived source and the untouched child stay unmeasured.
    expect(measure(reading, 'learned_concepts')).toMatchObject({ denominator: { value: 3 }, unmeasured: { count: 2 } });

    const before = observation('t1', '2026-01-10T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again });
    const inherited = calculateProgressReading(base({ period: january, ...history, observations: [before], targetStarted: [started('t1', before.id, before.answeredAt)] }));
    expect(measure(inherited, 'learned_concepts')).toMatchObject({ denominator: { value: 3 }, unmeasured: { count: 1 } });
  });

  it('an attempt after a merge touches the merged concept, not the archived sources', () => {
    const merged: RoadmapStructure = { version: '4', concepts: [{ id: 'ab', prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'ab', revision: 'r1', requiredLevel: 2 }, { id: 't2', conceptId: 'ab', revision: 'r1', requiredLevel: 2 }] };
    const after = observation('t1', '2026-01-20T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again });
    const reading = calculateProgressReading(base({
      period: january, roadmap: merged, replacedRoadmaps: [{ roadmap: pair('a', 'b'), replacedAt: '2026-01-15T00:00:00.000Z', appliedVersion: 4 }],
      observations: [after], targetStarted: [started('t1', after.id, after.answeredAt)],
    }));
    expect(measure(reading, 'learned_concepts')).toMatchObject({ denominator: { value: 3 }, unmeasured: { count: 2 } });
  });

  it('a target whose only answer was contested stays faced: the attempt happened, its outcome supports nothing', () => {
    const contested = observation('t1', '2026-01-10T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again, validity: 'contested' });
    const facts = { observations: [contested], targetStarted: [started('t1', contested.id, contested.answeredAt)] };
    const reading = calculateProgressReading(base({ period: january, ...facts }));
    expect(measure(reading, 'learned_targets')).toMatchObject({ value: 0, unmeasured: { count: 2 } });
    expect(measure(reading, 'learned_concepts')).toMatchObject({ value: 0, unmeasured: { count: 1 } });
    expect(measure(reading, 'observed_recall')).toMatchObject({ value: 0, sampleSize: 0 });
    expect(reading.retention.windows.map(({ sampleSize, excluded }) => ({ sampleSize, excluded }))).toEqual([
      { sampleSize: 0, excluded: { differentRevision: 0, ineligible: 0, notActive: 0 } }, { sampleSize: 0, excluded: { differentRevision: 0, ineligible: 0, notActive: 0 } },
    ]);
    // A start after the end of the period is not an attempt of the period.
    const earlier = calculateProgressReading(base({ period: { from: january.from, to: '2026-01-05T00:00:00.000Z' }, ...facts }));
    expect(measure(earlier, 'learned_targets')).toMatchObject({ unmeasured: { count: 3 } });
  });

  it('the first answer on a target removed afterwards still counts as an attempt before the removal, even with no TargetStarted fact for it', () => {
    // The evaluation of the first answer ended after a patch removed the concept: the progress calculation never produced a start for a target
    // outside the roadmap, but the evidence was saved with the time of the answer.
    const earlier: RoadmapStructure = { ...roadmap(), version: '2', concepts: [...roadmap().concepts, { id: 'old', prerequisiteIds: [] }], targets: [...roadmap().targets, { id: 't9', conceptId: 'old', revision: 'r1', requiredLevel: 2 }] };
    const facts = { period: january, replacedRoadmaps: [{ roadmap: earlier, replacedAt: '2026-01-20T00:00:00.000Z', appliedVersion: 3 }] };
    const without = calculateProgressReading(base({ ...facts }));
    const answered = observation('t9', '2026-01-10T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again });
    const withAnswer = calculateProgressReading(base({ ...facts, observations: [answered] }));
    expect(measure(withAnswer, 'learned_targets').unmeasured.count).toBe(measure(without, 'learned_targets').unmeasured.count - 1);
    expect(measure(withAnswer, 'learned_concepts').unmeasured.count).toBe(measure(without, 'learned_concepts').unmeasured.count - 1);
    // An answer after the end of the period is not an attempt of the period.
    const late = calculateProgressReading(base({ ...facts, observations: [observation('t9', '2026-02-10T00:00:00.000Z', { verdict: 'fail', rating: Rating.Again })] }));
    expect(measure(late, 'learned_targets').unmeasured.count).toBe(measure(without, 'learned_targets').unmeasured.count);
    // A target the progress calculation did start is read from its fact, as before.
    const started9 = calculateProgressReading(base({ ...facts, observations: [answered], targetStarted: [started('t9', answered.id, answered.answeredAt)] }));
    expect(measure(started9, 'learned_targets').unmeasured.count).toBe(measure(withAnswer, 'learned_targets').unmeasured.count);
  });

  it('a period that ends before the roadmap was approved has no roadmap in force: no population and no version in its context', () => {
    const approvedAt = '2026-02-01T00:00:00.000Z';
    const reading = calculateProgressReading(base({ period: january, approvedAt }));
    expect(measure(reading, 'learned_targets')).toMatchObject({ value: 0, denominator: { value: 0 }, unmeasured: { count: 0 } });
    expect(measure(reading, 'learned_concepts')).toMatchObject({ value: 0, denominator: { value: 0 }, unmeasured: { count: 0 } });
    expect(measure(reading, 'learned_targets').context).toMatchObject({ roadmapVersions: [], targetRevisions: [] });
    expect(reading.observedRecall.byConcept).toEqual([]);
    // Current mastery is the coverage of the current roadmap, whatever the period.
    expect(reading.currentMastery).toHaveLength(3);
    const across = calculateProgressReading(base({ approvedAt }));
    expect(measure(across, 'learned_targets')).toMatchObject({ denominator: { value: 3 } });
    expect(measure(across, 'learned_targets').context.roadmapVersions).toEqual(['3']);
  });
});

describe('observed recall per target and revision (FIXI07)', () => {
  it('observes the recall on the revision in force from its own anchor: a late answer on the earlier revision does not hide it', () => {
    const anchor = observation('t1', '2026-01-01T00:00:00.000Z');
    const reconfirm = observation('t1', '2026-01-06T00:00:00.000Z', { targetRevision: 'r2' });
    const late = observation('t1', '2026-01-07T00:00:00.000Z'); // an administration on r1 still open after the patch
    const recall = observation('t1', '2026-01-13T00:00:00.000Z', { targetRevision: 'r2' });
    const reading = calculateProgressReading(base({
      roadmap: roadmap('r2'), targetLearned: [learned('t1', anchor.id, '2026-01-01T00:00:00.000Z')], observations: [anchor, reconfirm, late, recall],
    }));
    expect(measure(reading, 'observed_recall')).toMatchObject({ value: 1, sampleSize: 1, denominator: { value: 1 } });
    expect(reading.observedRecall.targetIds).toEqual(['t1']);
    // The late answer is a recall of r1 from the answer of the first day, reported apart.
    expect(reading.observedRecall.earlierRevisions).toEqual([{ evidenceId: late.id, targetId: 't1', targetRevision: 'r1', success: true, at: late.answeredAt }]);
  });

  describe('learning speed (I08)', () => {
    const at = (day: number) => `2026-01-${String(day).padStart(2, '0')}T10:00:00.000Z`;
    /** t1: fail, partial, pass over a week (3 attempts, 7 days); t2: one pass the day it was learned (1 attempt, 0 days); t3 still in progress. */
    const history = () => {
      const t1 = [observation('t1', at(5), { verdict: 'fail', rating: Rating.Again }), observation('t1', at(8), { verdict: 'partial', rating: Rating.Again }), observation('t1', at(12))];
      const t2 = observation('t2', at(20));
      return { t1, t2, facts: { targetLearned: [learned('t1', t1[2]!.id, at(12)), learned('t2', t2.id, at(20))], conceptLearned: [conceptLearned('joins', ['t1', 't2'], at(20))] } };
    };

    it('counts first milestones per week, with attempts and calendar days to the first milestone, their median and size, and the cases still in progress apart', () => {
      const { t1, t2, facts } = history();
      const open = [observation('t3', at(25), { verdict: 'fail', rating: Rating.Again }), observation('t3', at(26), { verdict: 'dont_know', rating: Rating.Again }),
        observation('t3', at(27), { verdict: 'fail', rating: Rating.Again, validity: 'contested' })];
      const { velocity } = calculateProgressReading(base({ period: january, ...facts, observations: [...t1, t2, ...open] }));
      expect(velocity.weeks).toEqual([
        { weekStart: '2025-12-29', learnedTargets: 0, learnedConcepts: 0 }, { weekStart: '2026-01-05', learnedTargets: 0, learnedConcepts: 0 },
        { weekStart: '2026-01-12', learnedTargets: 1, learnedConcepts: 0 }, { weekStart: '2026-01-19', learnedTargets: 1, learnedConcepts: 1 },
        { weekStart: '2026-01-26', learnedTargets: 0, learnedConcepts: 0 },
      ]);
      expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 2, medianAttempts: 2, medianCalendarDays: 3.5, demonstrated: 0 });
      expect(velocity.firstMilestone.completed.cases.map(({ targetId, attempts, calendarDays }) => ({ targetId, attempts, calendarDays }))).toEqual([{ targetId: 't1', attempts: 3, calendarDays: 7 }, { targetId: 't2', attempts: 1, calendarDays: 0 }]);
      // The target not learned stays in the sample as «in corso», with its real attempts only: neither a «non so» nor a contested answer is one.
      expect(velocity.firstMilestone.inProgress).toEqual([{ targetId: 't3', conceptId: 'sub', revision: 'r1', requiredLevel: 2, attempts: 1, faced: true, firstAttemptAt: at(25), calendarDaysSoFar: expect.closeTo(6.58, 2) }]);
      expect(velocity.timeLabel).toMatch(/calendario/i);
      expect(velocity.timeLabel).toMatch(/non è tempo di studio attivo/i);
    });

    it('keeps the unfaced target in progress with zero attempts, and a median that does not exist without a completed case', () => {
      const { velocity } = calculateProgressReading(base({ period: january }));
      expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 0, medianAttempts: null, medianCalendarDays: null, cases: [] });
      expect(velocity.firstMilestone.inProgress.map(({ targetId, attempts, faced, firstAttemptAt }) => ({ targetId, attempts, faced, firstAttemptAt }))).toEqual([
        { targetId: 't1', attempts: 0, faced: false, firstAttemptAt: null }, { targetId: 't2', attempts: 0, faced: false, firstAttemptAt: null }, { targetId: 't3', attempts: 0, faced: false, firstAttemptAt: null },
      ]);
    });

    it('a reconfirmation or a new revision is not a new first milestone, and a pass below the required level is not a milestone', () => {
      const { t1, t2, facts } = history();
      const again = observation('t1', '2026-02-10T10:00:00.000Z', { targetRevision: 'r2' });
      const reading = calculateProgressReading(base({
        period: { from: january.from, to: '2026-02-28T23:59:59.999Z' }, roadmap: roadmap('r2'),
        targetLearned: [...facts.targetLearned, learned('t1', again.id, '2026-02-10T10:00:00.000Z', 'r2')], conceptLearned: facts.conceptLearned, observations: [...t1, t2, again],
      }));
      expect(reading.velocity.firstMilestone.completed.cases.filter(({ targetId }) => targetId === 't1')).toMatchObject([{ attempts: 3, learnedAt: at(12), revision: 'r1' }]);
      expect(reading.velocity.weeks.reduce((total, week) => total + week.learnedTargets, 0)).toBe(2);
      // An L1 pass on a target that requires L2 is an attempt of a target not learned.
      const easy = observation('t3', at(25), { level: 1 });
      expect(calculateProgressReading(base({ period: january, observations: [easy] })).velocity.firstMilestone.inProgress.find(({ targetId }) => targetId === 't3')).toMatchObject({ attempts: 1, faced: true });
    });

    it('keeps what was already demonstrated in a pretest or test-out out of the median, counted apart', () => {
      const { t1, facts } = history();
      const shown = observation('t2', at(2), { assessment: true });
      const { velocity } = calculateProgressReading(base({ period: january, targetLearned: [facts.targetLearned[0]!, learned('t2', shown.id, at(2))], observations: [...t1, shown] }));
      expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 1, medianAttempts: 3, medianCalendarDays: 7, demonstrated: 1 });
      expect(velocity.firstMilestone.completed.cases.map(({ targetId, origin }) => ({ targetId, origin }))).toEqual([{ targetId: 't2', origin: 'demonstrated' }, { targetId: 't1', origin: 'path' }]);
    });

    it('declares the perimeter: a period over two roadmap versions with other concepts or targets is not directly comparable', () => {
      const single = calculateProgressReading(base({ period: january })).velocity;
      expect(single.perimeter).toMatchObject({ directlyComparable: true, roadmapVersions: ['3'], addedTargetIds: [], removedTargetIds: [] });
      const earlier: RoadmapStructure = { version: '2', concepts: [{ id: 'joins', prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 }] };
      const split = calculateProgressReading(base({ period: january, replacedRoadmaps: [{ roadmap: earlier, replacedAt: at(15), appliedVersion: 3 }] })).velocity;
      expect(split.perimeter).toMatchObject({ directlyComparable: false, roadmapVersions: ['2', '3'], addedTargetIds: ['t2', 't3'], removedTargetIds: [] });
      expect(split.perimeter.note).toMatch(/non dimostrano|non dimostra/i);
      expect(split.domain).toBe('SQL');
      expect(split.context.targetRevisions.length).toBeGreaterThan(0);
    });

    describe('FIXI08', () => {
      it('refuses a period of more than ten years instead of building a row for every week of it', () => {
        expect(() => calculateProgressReading(base({ period: { from: january.from, to: '9999-12-31T23:59:59.999Z' } }))).toThrow(UnsupportedPeriodError);
        expect(calculateProgressReading(base({ period: january })).velocity.weeks).toHaveLength(5);
        const edge = calculateProgressReading(base({ period: { from: january.from, to: '2035-12-31T23:59:59.999Z' } }));
        expect(edge.velocity.weeks.length).toBeGreaterThan(500);
      });

      it('names the concept the first milestone was reached on, not the one a later split moved the target to', () => {
        const pass = observation('t1', at(12));
        const split: RoadmapStructure = {
          version: '4', concepts: [{ id: 'joins-a', prerequisiteIds: [] }, { id: 'joins-b', prerequisiteIds: [] }, { id: 'sub', prerequisiteIds: [] }],
          targets: [{ id: 't1', conceptId: 'joins-a', revision: 'r1', requiredLevel: 2 }, { id: 't2', conceptId: 'joins-b', revision: 'r1', requiredLevel: 2 }, { id: 't3', conceptId: 'sub', revision: 'r1', requiredLevel: 2 }],
        };
        const { velocity } = calculateProgressReading(base({ period: january, roadmap: split, replacedRoadmaps: [{ roadmap: roadmap(), replacedAt: at(20), appliedVersion: 4 }], targetLearned: [learned('t1', pass.id, at(12))], observations: [pass] }));
        expect(velocity.firstMilestone.completed.cases.map(({ targetId, conceptId }) => ({ targetId, conceptId }))).toEqual([{ targetId: 't1', conceptId: 'joins' }]);
        expect(velocity.firstMilestone.inProgress.find(({ targetId }) => targetId === 't2')).toMatchObject({ conceptId: 'joins-b' });
      });

      it('keeps in the context the attempts the counts are made of, also those before the period, without a roadmap that was not in force', () => {
        const before = observation('t1', '2025-12-20T10:00:00.000Z', { verdict: 'fail', rating: Rating.Again, level: 1, exerciseType: 'multiple_choice', reviewerVersion: 'rev-old' });
        const pass = observation('t1', at(12), { targetRevision: 'r2', exerciseType: 'completion' });
        const earlier: RoadmapStructure = { version: '2', concepts: [{ id: 'joins', prerequisiteIds: [] }], targets: [{ id: 't1', conceptId: 'joins', revision: 'r1', requiredLevel: 2 }] };
        const { velocity } = calculateProgressReading(base({
          period: january, roadmap: roadmap('r2'), replacedRoadmaps: [{ roadmap: earlier, replacedAt: '2025-12-28T00:00:00.000Z', appliedVersion: 3 }],
          targetLearned: [learned('t1', pass.id, at(12), 'r2')], observations: [before, pass],
        }));
        expect(velocity.firstMilestone.completed).toMatchObject({ sampleSize: 1, medianAttempts: 2 });
        expect(velocity.firstMilestone.completed.medianCalendarDays).toBeGreaterThan(22);
        expect(velocity.context.exerciseTypes).toEqual(expect.arrayContaining(['multiple_choice', 'completion']));
        expect(velocity.context.reviewerVersions).toContain('rev-old');
        expect(velocity.context.targetRevisions).toEqual(expect.arrayContaining([{ targetId: 't1', revision: 'r1', requiredLevel: 2 }, { targetId: 't1', revision: 'r2', requiredLevel: 2 }]));
        expect(velocity.context.roadmapVersions).toEqual(['3']);
      });

      it('counts a demonstration apart even when its only pass was contested and no attempt can be measured', () => {
        const shown = observation('t2', at(10), { assessment: true, validity: 'contested' });
        const { velocity } = calculateProgressReading(base({ period: january, targetLearned: [learned('t2', shown.id, at(10))], observations: [shown] }));
        expect(velocity.weeks.reduce((total, week) => total + week.learnedTargets, 0)).toBe(1);
        expect(velocity.firstMilestone.completed).toMatchObject({ firstMilestones: 1, demonstrated: 1, sampleSize: 0, medianAttempts: null, cases: [], unmeasured: { count: 1 } });
      });

      it('counts a first milestone of the path whose only pass was contested as a milestone with no measurable attempt', () => {
        const pass = observation('t1', at(10), { validity: 'contested' });
        const { velocity } = calculateProgressReading(base({ period: january, targetLearned: [learned('t1', pass.id, at(10))], observations: [pass] }));
        expect(velocity.firstMilestone.completed).toMatchObject({ firstMilestones: 1, demonstrated: 0, sampleSize: 0, cases: [], unmeasured: { count: 1 } });
      });
    });
  });
});

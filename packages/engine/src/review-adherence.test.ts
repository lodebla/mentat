import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import { buildMemoryPolicyDefinition, getInitialMemorySchedulerPolicy, reconstructMemory, type MemoryObservation, type MemorySchedulerPolicy } from './memory';
import type { RoadmapStructure, TargetLearnedConcession } from './progress';
import type { VersionInForce } from './progress-reading';
import { calculateReviewReading, measureNeedCoverage, measurePlanAdherence, measureReturn, memoryDueEpisodes, reviewNeeds, type RecordedDeadline } from './review-adherence';

const at = (days: number, hours = 0) => new Date(Date.parse('2026-03-01T09:00:00.000Z') + days * 86_400_000 + hours * 3_600_000).toISOString();
const sessions = (starts: string[], activities: string[] = []) => ({ starts, activities });

describe('measureReturn', () => {
  it('sees a return between the second and the seventh day after the first session', () => {
    expect(measureReturn(sessions([at(0), at(1)]), at(10)).returnedInFirstWeek).toBe('yes');
    expect(measureReturn(sessions([at(0), at(6, 23)]), at(10)).returnedInFirstWeek).toBe('yes');
    expect(measureReturn(sessions([at(1), at(0)]), at(3))).toMatchObject({ firstSessionAt: at(0), returnedInFirstWeek: 'yes', sessionsPerWeek: [2] });
  });

  it('does not count a second session on the first day or after the seventh', () => {
    expect(measureReturn(sessions([at(0), at(0, 23)]), at(10)).returnedInFirstWeek).toBe('no');
    expect(measureReturn(sessions([at(0), at(7)]), at(10)).returnedInFirstWeek).toBe('no');
  });

  it('keeps a first week still open apart from a missed return, and reads only the sessions started by its end', () => {
    expect(measureReturn(sessions([at(0)]), at(3)).returnedInFirstWeek).toBe('not_yet_observable');
    expect(measureReturn(sessions([at(0), at(2)]), at(1)).returnedInFirstWeek).toBe('not_yet_observable');
    expect(measureReturn(sessions([at(0)]), at(7)).returnedInFirstWeek).toBe('no');
    expect(measureReturn(sessions([]), at(3))).toMatchObject({ firstSessionAt: null, returnedInFirstWeek: 'no_sessions', sessionsPerWeek: [] });
  });

  it('counts sessions per week including empty weeks', () => {
    expect(measureReturn(sessions([at(15), at(0), at(2), at(6)]), at(22)).sessionsPerWeek).toEqual([3, 0, 1, 0]);
  });

  it('counts study resumed after an hour without activity as a session, also in the session still active', () => {
    // Started on day 0, answered minutes later, back on day 3 in the same session: a return.
    expect(measureReturn(sessions([at(0)], [at(0, 0.1), at(0, 0.5), at(3), at(3, 0.2)]), at(10))).toMatchObject({ returnedInFirstWeek: 'yes', sessionsPerWeek: [2, 0] });
    // Activity alone, an hour apart: two sessions; a start right after an activity is still a session of its own.
    expect(measureReturn(sessions([at(0, 1.1)], [at(0), at(0, 1)]), at(1)).sessionsPerWeek).toEqual([3]);
    expect(measureReturn(sessions([], [at(0), at(0, 0.9)]), at(1)).sessionsPerWeek).toEqual([1]);
  });
});

const period = { from: at(0), to: at(7) };
const past = { today: false, started: false };

describe('measurePlanAdherence', () => {
  it('keeps proposed and uncompleted reviews of past days in the denominator, a target proposed twice counting twice', () => {
    const { adherence, days } = measurePlanAdherence([
      { planDay: '2026-03-02', planVersion: 4, proposedTargetIds: ['b', 'c'], completedTargetIds: ['b', 'c'], evaluatingTargetIds: [], ...past },
      { planDay: '2026-03-01', planVersion: 2, proposedTargetIds: ['c', 'a', 'b'], completedTargetIds: ['a'], evaluatingTargetIds: [], ...past },
    ], period);
    expect(adherence).toMatchObject({ id: 'review_adherence', value: 0.6, denominator: { value: 5 }, sampleSize: 5, unmeasured: { count: 0 }, period });
    expect(days[0]).toEqual({ planDay: '2026-03-01', planVersion: 2, proposedTargetIds: ['a', 'b', 'c'], completedTargetIds: ['a'], notCompletedTargetIds: ['b', 'c'], evaluatingTargetIds: [], notYetObservableTargetIds: [] });
  });

  it('does not credit the plan with reviews it did not propose, and keeps an answer still in evaluation apart', () => {
    const { adherence, days } = measurePlanAdherence([{ planDay: '2026-03-01', planVersion: 1, proposedTargetIds: ['a', 'b', 'c'], completedTargetIds: ['a', 'z'], evaluatingTargetIds: ['b', 'y'], ...past }], period);
    expect(adherence).toMatchObject({ value: 0.5, denominator: { value: 2 }, unmeasured: { count: 1 } });
    expect(days[0]).toMatchObject({ completedTargetIds: ['a'], notCompletedTargetIds: ['c'], evaluatingTargetIds: ['b'] });
  });

  it('reads today\'s review not started yet as not yet observable, and today\'s started review as it stands', () => {
    const unstarted = measurePlanAdherence([{ planDay: '2026-03-01', planVersion: 1, proposedTargetIds: ['a', 'b'], completedTargetIds: [], evaluatingTargetIds: [], today: true, started: false }], period);
    expect(unstarted.adherence).toMatchObject({ value: null, denominator: { value: 0 }, unmeasured: { count: 2 } });
    expect(unstarted.days[0]).toMatchObject({ notCompletedTargetIds: [], notYetObservableTargetIds: ['a', 'b'] });
    const started = measurePlanAdherence([{ planDay: '2026-03-01', planVersion: 1, proposedTargetIds: ['a', 'b'], completedTargetIds: ['a'], evaluatingTargetIds: [], today: true, started: true }], period);
    expect(started.adherence).toMatchObject({ value: 0.5, denominator: { value: 2 } });
    expect(started.days[0]).toMatchObject({ notCompletedTargetIds: ['b'], notYetObservableTargetIds: [] });
  });

  it('is not evaluable without proposed reviews', () => {
    expect(measurePlanAdherence([], period).adherence).toMatchObject({ value: null, denominator: { value: 0 } });
  });
});

describe('measureNeedCoverage', () => {
  it('counts unserved deadlines in the real need, also those opened before the period', () => {
    const coverage = measureNeedCoverage([
      { targetId: 'a', reason: 'due', neededAt: at(1), verifiedAt: at(2) },
      { targetId: 'b', reason: 'due', neededAt: at(-3) },
      { targetId: 'c', reason: 'reconfirm', neededAt: at(3), verifiedAt: at(4) },
      { targetId: 'd', reason: 'due', neededAt: at(9), verifiedAt: at(9) },
      { targetId: 'e', reason: 'due', neededAt: at(-3), verifiedAt: at(-1) },
    ], period, at(20));
    expect(coverage).toMatchObject({ id: 'review_coverage', value: 2 / 3, denominator: { value: 3 }, needTargetIds: ['a', 'b', 'c'], verifiedTargetIds: ['a', 'c'], notVerifiedTargetIds: ['b'] });
    expect(coverage.byReason).toEqual({ due: { needs: 2, verified: 1 }, reconfirm: { needs: 1, verified: 1 } });
  });

  it('does not count a check after the period, nor a deadline still to come in an open period', () => {
    const needs = [{ targetId: 'a', reason: 'due' as const, neededAt: at(2), verifiedAt: at(8) }, { targetId: 'b', reason: 'due' as const, neededAt: at(5) }];
    expect(measureNeedCoverage(needs, period, at(20))).toMatchObject({ value: 0, denominator: { value: 2 } });
    expect(measureNeedCoverage(needs, period, at(3))).toMatchObject({ value: 0, denominator: { value: 1 }, needTargetIds: ['a'] });
  });

  it('keeps a need a new revision closed before any check apart, never as a missed one', () => {
    const coverage = measureNeedCoverage([{ targetId: 'a', reason: 'due', neededAt: at(1), verifiedAt: at(5), closedAt: at(3) }], period, at(20));
    expect(coverage).toMatchObject({ value: null, denominator: { value: 0 }, unmeasured: { count: 1 } });
  });

  it('names a target covered once and due again only among the ones still uncovered', () => {
    const coverage = measureNeedCoverage([
      { targetId: 'a', reason: 'due', neededAt: at(1), verifiedAt: at(2) },
      { targetId: 'a', reason: 'due', neededAt: at(4) },
    ], period, at(20));
    expect(coverage).toMatchObject({ value: 0.5, denominator: { value: 2 }, needTargetIds: ['a'], verifiedTargetIds: [], notVerifiedTargetIds: ['a'] });
  });
});

// Only what the needs read: ids, concepts, revisions and required levels.
const roadmap = (version: string, revisionOfA: string | null) => ({
  version, concepts: [{ id: 'k', title: 'K', prerequisiteIds: [] }],
  targets: [
    ...(revisionOfA ? [{ id: 'a', conceptId: 'k', revision: revisionOfA, statement: 'a', requiredLevel: 2 }] : []),
    { id: 'b', conceptId: 'k', revision: '1', statement: 'b', requiredLevel: 2 },
  ],
}) as unknown as RoadmapStructure;

describe('reviewNeeds', () => {
  const versions: VersionInForce[] = [
    { roadmap: roadmap('1', '1'), since: at(0), until: at(10) },
    { roadmap: roadmap('2', '2'), since: at(10), until: at(20) },
    { roadmap: roadmap('3', null), since: at(20), until: null },
  ];
  const learned = [{ targetId: 'a', grantedAt: at(0) }] as unknown as TargetLearnedConcession[];

  it('reads the deadlines of the revision in force, closed by the revision that replaces it', () => {
    const needs = reviewNeeds({
      versions, targetLearned: learned, observations: [],
      dueEpisodes: [
        { targetId: 'a', targetRevision: '1', dueAt: at(3), nextObservationAt: null },
        { targetId: 'a', targetRevision: '1', dueAt: at(12), nextObservationAt: null },
        { targetId: 'b', targetRevision: '1', dueAt: at(4), nextObservationAt: at(6) },
      ],
    });
    expect(needs).toContainEqual({ targetId: 'a', reason: 'due', neededAt: at(3), closedAt: at(10) });
    expect(needs).toContainEqual({ targetId: 'b', reason: 'due', neededAt: at(4), verifiedAt: at(6) });
    expect(needs.filter(({ neededAt }) => neededAt === at(12))).toEqual([]);
  });

  it('asks a learned target to be reconfirmed from the version that revised it, checked at the required level', () => {
    const needs = reviewNeeds({
      versions, targetLearned: learned, dueEpisodes: [],
      observations: [
        { targetId: 'a', targetRevision: '2', answeredAt: at(11), level: 1, validity: 'active', afterClarification: false },
        { targetId: 'a', targetRevision: '2', answeredAt: at(12), level: 2, validity: 'contested', afterClarification: false },
        { targetId: 'a', targetRevision: '2', answeredAt: at(13), level: 2, validity: 'active', afterClarification: false },
      ],
    });
    expect(needs).toEqual([{ targetId: 'a', reason: 'reconfirm', neededAt: at(10), verifiedAt: at(13), closedAt: at(20) }]);
    expect(reviewNeeds({ versions, targetLearned: [], dueEpisodes: [], observations: [] })).toEqual([]);
  });
});

describe('memoryDueEpisodes', () => {
  const observation = (id: string, answeredAt: string, sequence: number): MemoryObservation => ({
    id, targetId: 'a', targetRevision: '1', answeredAt, recordedAt: answeredAt, sequence, afterClarification: false, validity: 'active', rating: Rating.Good,
  } as MemoryObservation);

  it('keeps every deadline the estimate had, with the check that followed it, and drops one the learner anticipated', async () => {
    const initial = await getInitialMemorySchedulerPolicy();
    const episodes = await memoryDueEpisodes([observation('1', at(0), 1), observation('2', at(30), 2)], () => initial);
    expect(episodes).toHaveLength(2);
    expect(episodes[0]).toMatchObject({ targetId: 'a', targetRevision: '1', nextObservationAt: at(30) });
    expect(episodes[0]!.dueAt < at(30)).toBe(true);
    expect(episodes[1]).toMatchObject({ nextObservationAt: null });
    const anticipated = await memoryDueEpisodes([observation('1', at(0), 1), observation('2', at(0, 0.01), 2)], () => initial);
    expect(anticipated.filter(({ nextObservationAt }) => nextObservationAt !== null)).toEqual([]);
  });

  it('computes each deadline with the policy in force when its observation was recorded (V14)', async () => {
    const initial = await getInitialMemorySchedulerPolicy();
    const migrated = { ...(await buildMemoryPolicyDefinition({ configuration: { desiredRetention: 0.8 } })), schedulerPolicyVersion: 'fsrs-v2' };
    const observations = [observation('1', at(0), 1), observation('2', at(30), 5)];
    const byTime = await memoryDueEpisodes(observations, ({ sequence }) => sequence < 3 ? initial : migrated);
    const before = await memoryDueEpisodes(observations, () => initial);
    const after = await memoryDueEpisodes(observations, () => migrated);
    const first = (episodes: readonly { nextObservationAt: string | null; dueAt: string }[]) => episodes.find(({ nextObservationAt }) => nextObservationAt !== null)!;
    const last = (episodes: readonly { nextObservationAt: string | null; dueAt: string }[]) => episodes.find(({ nextObservationAt }) => nextObservationAt === null)!;
    // The deadline after the first observation is the one of its time; the one after the second, the migrated policy's.
    expect(first(byTime).dueAt).toBe(first(before).dueAt);
    expect(last(byTime).dueAt).toBe(last(after).dueAt);
    expect(Date.parse(last(after).dueAt)).toBeGreaterThan(Date.parse(last(before).dueAt));
  });

  it('reads the deadlines the snapshots recorded: the same at the same library, the uncontested history unchanged by another policy (V14)', async () => {
    const initial = await getInitialMemorySchedulerPolicy();
    const migrated = { ...(await buildMemoryPolicyDefinition({ configuration: { desiredRetention: 0.8 } })), schedulerPolicyVersion: 'fsrs-v2' };
    const observations = [observation('1', at(0), 1), observation('2', at(30), 5)];
    const snapshotOf = async (support: readonly MemoryObservation[], sequence: number, recordedAt: string, policy: MemorySchedulerPolicy): Promise<RecordedDeadline> => {
      const { memory } = await reconstructMemory({ targetId: 'a', targetRevision: '1', observations: support }, policy);
      return { targetId: 'a', targetRevision: '1', sequence, recordedAt, supportEvidenceIds: memory.supportEvidenceIds, dueAt: memory.status === 'scheduled' ? memory.dueAt : null };
    };
    const recorded = [await snapshotOf(observations.slice(0, 1), 1, at(0), initial), await snapshotOf(observations, 5, at(30), initial)];
    const initialEpisodes = await memoryDueEpisodes(observations, () => initial);
    // Same library and policy: reading the snapshots is the recalculation.
    expect(await memoryDueEpisodes(observations, () => initial, recorded)).toEqual(initialEpisodes);
    // A policy that gives other deadlines (as another library would recalculate them): the history read from the snapshots stays.
    expect(await memoryDueEpisodes(observations, () => migrated)).not.toEqual(initialEpisodes);
    expect(await memoryDueEpisodes(observations, () => migrated, recorded)).toEqual(initialEpisodes);
    // A migration while the deadline is still open moves it (only that one); a migration after it passed does not rewrite it.
    const migration = await snapshotOf(observations, 9, at(30, 1), migrated);
    const afterMigration = await memoryDueEpisodes(observations, () => migrated, [...recorded, migration]);
    expect(afterMigration.filter(({ nextObservationAt }) => nextObservationAt !== null)).toEqual(initialEpisodes.filter(({ nextObservationAt }) => nextObservationAt !== null));
    expect(afterMigration.find(({ nextObservationAt }) => nextObservationAt === null)?.dueAt).toBe(migration.dueAt);
    expect(migration.dueAt).not.toBe(recorded[1]!.dueAt);
    const late = { ...migration, recordedAt: at(3_000) };
    expect(await memoryDueEpisodes(observations, () => migrated, [...recorded, late])).toEqual(initialEpisodes);
    // An evidence contested since: the snapshots no longer rest on the valid observations, so the deadline is recalculated (V10).
    const contested: MemoryObservation[] = [observations[0]!, { ...observations[1]!, validity: 'contested' }, observation('3', at(60), 7)];
    expect((await memoryDueEpisodes(contested, () => migrated, recorded)).find(({ nextObservationAt }) => nextObservationAt === null)?.dueAt)
      .toBe((await memoryDueEpisodes(contested, () => migrated)).find(({ nextObservationAt }) => nextObservationAt === null)?.dueAt);
  });
});

describe('calculateReviewReading', () => {
  it('reads an open period up to now and keeps adherence, coverage and return apart', () => {
    const reading = calculateReviewReading({
      now: new Date(at(3)), period: { from: at(0), to: at(5) }, sessions: { starts: [at(0), at(2)], activities: [] },
      planDays: [{ planDay: '2026-03-03', planVersion: 1, proposedTargetIds: ['a', 'b'], completedTargetIds: ['a'], evaluatingTargetIds: [], today: true, started: true }],
      needs: [{ targetId: 'a', reason: 'due', neededAt: at(1), verifiedAt: at(2) }, { targetId: 'b', reason: 'due', neededAt: at(1) }, { targetId: 'c', reason: 'due', neededAt: at(1) }],
    });
    expect(reading.adherence.value).toBe(0.5);
    expect(reading.coverage.value).toBeCloseTo(1 / 3, 9);
    expect(reading.adherence.definition).not.toBe(reading.coverage.definition);
    expect(reading.return).toMatchObject({ returnedInFirstWeek: 'yes', sessionsPerWeek: [2] });
  });
});

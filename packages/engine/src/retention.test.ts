import { Rating } from 'ts-fsrs';
import { describe, expect, it } from 'vitest';
import type { RoadmapStructure } from './progress';
import { calculateProgressReading, MEASURE_DEFINITIONS, type MeasureDefinition, type ProgressReadingInput, type ReadingObservation } from './progress-reading';

// I07: retention at about 7, 30 and 90 days is part of the reading of a period: same chronology as observed recall, same measurable window,
// same versioned definitions. The cases of the pure rule prepared for I07 (`measureRetention`) are kept here, read through the reading.
const start = Date.parse('2026-01-01T10:00:00Z');
const DAY = 86_400_000;
const at = (days: number) => new Date(start + days * DAY).toISOString();
let sequence = 0;

/** A memory observation with the recall outcome and the FSRS rating persisted on its evidence, as E05 derived them. */
function seen(targetId: string, days: number, rating: ReadingObservation['rating'], extra: Partial<ReadingObservation> = {}): ReadingObservation {
  sequence += 1;
  return {
    id: `e${sequence}`, targetId, targetRevision: 'r1', answeredAt: at(days), recordedAt: at(days), sequence, answerSequence: sequence, afterClarification: false, validity: 'active',
    rating, recallOutcome: rating === Rating.Good ? 'success' : rating === Rating.Again ? 'failure' : 'not_measured',
    conceptId: 'c', level: 2, verdict: rating === Rating.Again ? 'fail' : 'pass', assessment: false, exerciseType: 'completion', reviewerVersion: null,
    modelConfigId: null, policyVersion: 'policy-1', engineVersion: 'engine-1', ...extra,
  };
}

const roadmap = (revision = 'r1'): RoadmapStructure => ({
  version: '1', concepts: [{ id: 'c', prerequisiteIds: [] }],
  targets: ['a', 'b', 'c', 't', 'u'].map((id) => ({ id, conceptId: 'c', revision, requiredLevel: 2 })),
});

const input = (observations: ReadingObservation[], overrides: Partial<ProgressReadingInput> = {}): ProgressReadingInput => ({
  now: new Date(start + 400 * DAY), period: { from: at(0), to: at(400) }, domain: 'SQL', roadmap: roadmap(), approvedAt: at(0), replacedRoadmaps: [],
  targetStarted: [], targetLearned: [], conceptLearned: [], currentTargets: [], observations, fsrs: [], ...overrides,
});
const retention = (observations: ReadingObservation[], overrides: Partial<ProgressReadingInput> = {}) => calculateProgressReading(input(observations, overrides)).retention;
const windowOf = (reading: ReturnType<typeof retention>, days: number) => reading.windows.find((entry) => entry.days === days)!;

describe('retention at about 7, 30 and 90 days (I07)', () => {
  it.each([
    [4.99, undefined],
    [5, 7],
    [9, 7],
    [9.01, undefined],
    [24.99, undefined],
    [25, 30],
    [35, 30],
    [35.01, undefined],
    [79.99, undefined],
    [80, 90],
    [100, 90],
    [100.01, undefined],
  ] as const)('places a recall after %s days in the window of %s days, bounds included', (delay, expected) => {
    const reading = retention([seen('t', 0, Rating.Good), seen('t', delay, Rating.Good)]);
    expect(windowOf(reading, 7).sampleSize).toBe(expected === 7 ? 1 : 0);
    expect(windowOf(reading, 30).sampleSize).toBe(expected === 30 ? 1 : 0);
    expect(windowOf(reading, 90).sampleSize).toBe(expected === 90 ? 1 : 0);
    expect(reading.outsideWindows.observedDelaysDays).toEqual(expected ? [] : [(Date.parse(at(delay)) - start) / DAY]);
  });

  it('counts Good as success and Again as failure with the real delays and the denominator of each window', () => {
    const reading = retention([seen('a', 0, Rating.Good), seen('a', 7, Rating.Good), seen('b', 0, Rating.Good), seen('b', 6.5, Rating.Again), seen('c', 1, Rating.Again), seen('c', 9, Rating.Good)]);
    expect(windowOf(reading, 7)).toMatchObject({
      status: 'assessable', successes: 2, failures: 1, sampleSize: 3, rate: 2 / 3, minDays: 5, maxDays: 9,
      denominator: { value: 3, description: 'Richiami idonei con un ritardo fra 5 e 9 giorni nel periodo.' }, observedDelaysDays: [6.5, 7, 8],
    });
    expect(windowOf(reading, 30)).toMatchObject({ status: 'not_assessable', successes: null, failures: null, rate: null, sampleSize: 0, denominator: { value: 0 } });
  });

  it('measures each recall from the previous valid observation, not from the first', () => {
    const reading = retention([seen('t', 0, Rating.Good), seen('t', 7, Rating.Good), seen('t', 37, Rating.Again)]);
    expect(windowOf(reading, 7).sampleSize).toBe(1);
    expect(windowOf(reading, 30)).toMatchObject({ status: 'assessable', successes: 0, failures: 1, rate: 0, observedDelaysDays: [30] });
    const long = retention([seen('t', 0, Rating.Good), seen('t', 90, Rating.Again), seen('t', 180, Rating.Good)]);
    expect(windowOf(long, 90)).toMatchObject({ status: 'assessable', successes: 1, failures: 1, sampleSize: 2, observedTargets: 1, rate: 0.5 });
  });

  it('reports a window without observations as not assessable, never zero or passed, whatever the calendar says', () => {
    const empty = { status: 'not_assessable', successes: null, failures: null, rate: null, sampleSize: 0, denominator: { value: 0 }, observedDelaysDays: [], excluded: { differentRevision: 0, ineligible: 0, notActive: 0 } };
    const once = [seen('t', 0, Rating.Good)];
    for (const days of [8, 40, 400]) {
      const reading = retention(once, { now: new Date(start + days * DAY), period: { from: at(0), to: at(days) } });
      expect(windowOf(reading, 7)).toMatchObject(empty);
      expect(windowOf(reading, 30)).toMatchObject(empty);
      expect(windowOf(reading, 90)).toMatchObject(empty);
    }
    expect(windowOf(retention([]), 7)).toMatchObject(empty);
  });

  it('tells targets still too recent for a window at the end of the period apart from missing data', () => {
    const observations = [seen('t', 0, Rating.Good), seen('u', 0, Rating.Good)];
    const reading = retention(observations, { now: new Date(start + 6 * DAY), period: { from: at(0), to: at(6) } });
    expect(windowOf(reading, 7)).toMatchObject({ status: 'not_assessable', notYetObservable: 0 });
    expect(windowOf(reading, 30)).toMatchObject({ status: 'not_assessable', notYetObservable: 2 });
    // A closed period reads at its own end, not at the moment of reading.
    expect(retention(observations, { now: new Date(start + 100 * DAY), period: { from: at(0), to: at(6) } })).toEqual(reading);
    // A target whose last valid observation is on a revision no longer in force will not be recalled on it: not «not yet observable».
    expect(windowOf(retention(observations, { roadmap: roadmap('r2'), period: { from: at(0), to: at(6) } }), 30).notYetObservable).toBe(0);
  });

  it('distinguishes no anchor, too soon, open and elapsed on the revision in force at the end of the period', () => {
    const before = (delay: number) => (200 * DAY - delay) / DAY;
    const reading = retention([
      seen('a', before(80 * DAY - 1), Rating.Good), seen('b', 120, Rating.Good), seen('c', 100, Rating.Again),
      seen('t', before(100 * DAY + 1), Rating.Good), seen('t', 190, Rating.Good, { afterClarification: true }),
      seen('u', 100, Rating.Good, { targetRevision: 'old' }), seen('u', 150, Rating.Good, { validity: 'contested' }),
      seen('t', 201, Rating.Again),
    ], { period: { from: at(185), to: at(200) } });
    expect(reading.withoutObservation).toBe(1);
    expect(windowOf(reading, 90)).toMatchObject({ status: 'not_assessable', rate: null, failures: null,
      observedTargets: 0, notYetObservable: 1, inWindow: 2, pastWindow: 1, excluded: { ineligible: 1 } });
  });

  it('counts attempts by delay, not by time since the first pass, and keeps the end snapshot separate', () => {
    const reading = retention([
      seen('t', 0, Rating.Good), seen('t', 45, Rating.Good), seen('t', 90, Rating.Good),
      seen('u', 0, Rating.Good), seen('u', 80, Rating.Again), seen('u', 180, Rating.Good),
      seen('a', 0, Rating.Again), seen('a', 90, Rating.Good),
    ], { period: { from: at(80), to: at(180) } });
    expect(windowOf(reading, 90)).toMatchObject({ successes: 2, failures: 1, sampleSize: 3, observedTargets: 2,
      observedDelaysDays: [80, 90, 100], notYetObservable: 1, inWindow: 2, pastWindow: 0 });
    expect(reading.withoutObservation).toBe(2);
    expect(reading.outsideWindows.observedDelaysDays).toEqual([45]);
  });

  it('keeps other revisions, ineligible answers and non-active evidence out of the rates, reported with the window of their delay', () => {
    const reading = retention([
      seen('t', 0, Rating.Good),
      seen('t', 5, null), // does not measure memory: neither a recall nor a new anchor
      seen('t', 6, Rating.Again, { afterClarification: true }),
      seen('t', 6.5, Rating.Again, { validity: 'invalidated' }),
      seen('t', 6.8, Rating.Again, { validity: 'contested' }),
      seen('t', 7, Rating.Good),
      seen('t', 14, Rating.Good, { targetRevision: 'r2' }),
      seen('t', 21, Rating.Again, { targetRevision: 'r2' }),
    ], { roadmap: roadmap('r2') });
    expect(windowOf(reading, 7)).toMatchObject({ successes: 1, failures: 1, sampleSize: 2, observedDelaysDays: [7, 7], excluded: { differentRevision: 1, ineligible: 2, notActive: 2 } });
    expect(windowOf(reading, 30)).toMatchObject({ sampleSize: 0, excluded: { differentRevision: 0, ineligible: 0, notActive: 0 } });
    expect(reading.outsideWindows.observedDelaysDays).toEqual([]);
  });

  it('orders by the real answer time, not by input order nor by the time the evaluation was recorded', () => {
    const first = seen('t', 0, Rating.Good, { recordedAt: at(3) });
    const second = seen('t', 30, Rating.Good);
    expect(windowOf(retention([second, first]), 30)).toMatchObject({ sampleSize: 1, observedDelaysDays: [30] });
  });

  it('reads the recall outcome and rating persisted on the evidence, never the didactic verdict', () => {
    const reading = retention([
      seen('a', 0, Rating.Good), seen('a', 7, null, { verdict: 'pass', level: 1 }), // a pass that measured no memory
      seen('b', 0, Rating.Good), seen('b', 7, Rating.Good, { verdict: 'fail' }), // the stored rating speaks, not a verdict read again
      seen('c', 0, Rating.Good), seen('c', 7, Rating.Good, { recallOutcome: 'failure' }), // outcome and rating disagree: no memory measured
    ]);
    expect(windowOf(reading, 7)).toMatchObject({ successes: 1, failures: 0, sampleSize: 1, excluded: { ineligible: 2 } });
  });

  it('counts the recalls of the period only, measured from anchors before it; a later recall never rewrites a closed period', () => {
    const observations = [seen('t', 0, Rating.Good), seen('t', 7, Rating.Good), seen('t', 14, Rating.Again)];
    const period = { from: at(10), to: at(20) };
    const closed = retention(observations, { period, now: new Date(start + 20 * DAY) });
    expect(windowOf(closed, 7)).toMatchObject({ successes: 0, failures: 1, observedDelaysDays: [7] });
    const later = retention([...observations, seen('t', 21, Rating.Good), seen('t', 30, Rating.Again, { validity: 'contested' })], { period, now: new Date(start + 40 * DAY) });
    expect(later).toEqual(closed);
  });

  it('declares each window with definition, version, measurable period and context; a later definition does not reconstruct earlier data', () => {
    const observations = [seen('t', 0, Rating.Good), seen('t', 7, Rating.Good)];
    const reading = calculateProgressReading(input(observations));
    expect(reading.retention.windows.map(({ id, version, days }) => ({ id, version, days }))).toEqual([
      { id: 'retention_7d', version: 'retention-7d-v1', days: 7 },
      { id: 'retention_30d', version: 'retention-30d-v1', days: 30 },
      { id: 'retention_90d', version: 'retention-90d-v1', days: 90 },
    ]);
    for (const window of reading.retention.windows) {
      expect(window).toMatchObject({ introducedAt: expect.any(String), definition: expect.any(String), period: { from: at(0), to: at(400), neverCollectedBefore: false } });
      expect(window.context).toEqual(reading.measures[0]!.context);
    }
    // The reading's measures are the four of I03 and the depth measures of LEARNQA: retention is read in its own section.
    expect(reading.measures.map(({ id }) => id)).toEqual(['learned_targets', 'learned_concepts', 'reconfirmations', 'observed_recall', 'level_progress', 'frontier_depth', 'first_attempt_success', 'repeated_recalls']);

    const v2: MeasureDefinition = { ...MEASURE_DEFINITIONS.find(({ id }) => id === 'retention_7d')!, version: 'retention-7d-v2', introducedAt: at(5), collectedSince: at(10) };
    const next = calculateProgressReading(input(observations, { definitions: [v2] })).retention.windows;
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ version: 'retention-7d-v2', status: 'not_assessable', sampleSize: 0, period: { measurableFrom: at(10), neverCollectedBefore: true } });
  });
});

describe('retention per target and revision (FIXI07)', () => {
  it('measures each answer from the last valid observation of its own revision: a late answer on an earlier revision never replaces the current anchor', () => {
    const observations = [
      seen('t', 0, Rating.Good),
      seen('t', 5, Rating.Good, { targetRevision: 'r2' }),
      seen('t', 6, Rating.Good), // the answer to an administration on r1 still open after the patch
      seen('t', 12, Rating.Good, { targetRevision: 'r2' }),
    ];
    const reading = retention(observations, { roadmap: roadmap('r2'), now: new Date(start + 13 * DAY), period: { from: at(0), to: at(13) } });
    // The recall on r2 is measured from the answer on r2 seven days before; the late answer is a recall of r1 from its own anchor.
    expect(windowOf(reading, 7)).toMatchObject({ successes: 2, sampleSize: 2, observedDelaysDays: [6, 7], excluded: { differentRevision: 1 } });
    // On day 8 the last valid observation on the revision in force is the one of day 5: t can still be recalled on r2, not yet at 7 days.
    const early = retention(observations.slice(0, 3), { roadmap: roadmap('r2'), now: new Date(start + 8 * DAY), period: { from: at(0), to: at(8) } });
    expect(windowOf(early, 7).notYetObservable).toBe(1);
  });

  it('names in the context of a window the revision and the required level of every recall it counts, also of a revision no longer in force', () => {
    const concepts = [{ id: 'c', prerequisiteIds: [] }];
    const before: RoadmapStructure = { version: '1', concepts, targets: [{ id: 't', conceptId: 'c', revision: 'r1', requiredLevel: 2 }] };
    const after: RoadmapStructure = { version: '2', concepts, targets: [{ id: 't', conceptId: 'c', revision: 'r2', requiredLevel: 3 }] };
    // The patch to r2 is applied on day 5; the answer of day 7 closes an administration opened on r1 before it. The period starts after the patch.
    const reading = retention([seen('t', 0, Rating.Good), seen('t', 7, Rating.Good)], {
      roadmap: after, replacedRoadmaps: [{ roadmap: before, replacedAt: at(5), appliedVersion: 2 }], now: new Date(start + 10 * DAY), period: { from: at(6), to: at(10) },
    });
    const window = windowOf(reading, 7);
    expect(window).toMatchObject({ sampleSize: 1, observedDelaysDays: [7] });
    expect(window.context.targetRevisions).toEqual([{ targetId: 't', revision: 'r2', requiredLevel: 3 }, { targetId: 't', revision: 'r1', requiredLevel: 2 }]);
    // A window that counts nothing on r1 keeps the context of the versions in force.
    expect(windowOf(reading, 30).context.targetRevisions).toEqual([{ targetId: 't', revision: 'r2', requiredLevel: 3 }]);
  });
});

import { Type, type Static } from '@sinclair/typebox';

const Level = Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]);
const Score = Type.Union([Type.Literal(0), Type.Literal(1), Type.Null()]);
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

/** The rating of a target and level. Without observations it is the prior, declared as such: never a measure of mastery. */
export const TesterEloTargetSchema = Type.Object(
  {
    targetId: Type.String(),
    targetRevision: Type.String(),
    level: Level,
    rating: Type.Number(),
    observations: Type.Integer({ minimum: 0 }),
    status: Type.Union([Type.Literal('initial_estimate'), Type.Literal('poorly_observed'), Type.Literal('observed')]),
  },
  { additionalProperties: false },
);

const UpdateView = Type.Object(
  {
    state: Type.Union([Type.Literal('applied'), Type.Literal('skipped')]),
    reason: Type.Optional(Type.String()),
    eloScore: Score,
    predictionUsedForUpdate: NullableNumber,
    ratingBefore: Type.Number(),
    ratingAfter: Type.Number(),
    delta: Type.Number(),
  },
  { additionalProperties: false },
);

/** One administration: the prediction saved before the answer, the grade, the score Elo used, the rating before and after, the signed delta. */
export const TesterEloAdministrationSchema = Type.Object(
  {
    exerciseId: Type.String(),
    targetId: Type.String(),
    targetRevision: Type.String(),
    level: Level,
    itemId: Type.String(),
    itemVersion: Type.Integer(),
    shownAt: Type.String(),
    difficultyBand: Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('difficult')]),
    itemDifficulty: Type.Object(
      { estimate: Type.Number(), calibrated: Type.Literal(false), itemAfter: Type.Null(), itemDelta: Type.Null() },
      { additionalProperties: false },
    ),
    originalPrediction: Type.Number(),
    prediction: Type.Object(
      {
        predictionId: Type.String(),
        predictedAt: Type.String(),
        learnerRating: Type.Number(),
        observations: Type.Integer({ minimum: 0 }),
        guessingProbability: Type.Number(),
        policyVersion: Type.String(),
      },
      { additionalProperties: false },
    ),
    grade: Type.Union([Type.String(), Type.Null()]),
    eloScore: Score,
    state: Type.Union([Type.Literal('pending'), Type.Literal('applied'), Type.Literal('skipped'), Type.Literal('recalculated')]),
    reason: Type.Optional(Type.String()),
    recalculationId: Type.Optional(Type.String()),
    predictionUsedForUpdate: NullableNumber,
    ratingBefore: Type.Optional(Type.Number()),
    ratingAfter: Type.Optional(Type.Number()),
    delta: Type.Optional(Type.Number()),
    updatedAt: Type.Optional(Type.String()),
    recalculationOutcome: Type.Optional(Type.Union([Type.Literal('recalculated'), Type.Literal('excluded')])),
    excludedBecause: Type.Optional(Type.String()),
    original: Type.Optional(UpdateView),
  },
  { additionalProperties: false },
);

/** What the tester view shows of Elo for a project. Only the owner reads it, with the view enabled and on; no ordinary answer carries any of it. */
export const TesterEloViewSchema = Type.Object(
  {
    policyVersion: Type.String(),
    scoreMappingVersion: Type.String(),
    parameters: Type.Object({ prior: Type.Number(), scale: Type.Number(), learnerK: Type.Number(), itemK: Type.Number() }, { additionalProperties: false }),
    /** The bands of the items are initial estimates, not calibrated difficulties (`itemK` is 0). */
    itemDifficultyCalibrated: Type.Literal(false),
    /** The sample below which a rating is declared poorly observed. */
    poorlyObservedBelow: Type.Integer({ minimum: 1 }),
    targets: Type.Array(TesterEloTargetSchema),
    administrations: Type.Array(TesterEloAdministrationSchema),
  },
  { additionalProperties: false },
);

export type TesterEloView = Static<typeof TesterEloViewSchema>;
export type TesterEloTarget = Static<typeof TesterEloTargetSchema>;
export type TesterEloAdministration = Static<typeof TesterEloAdministrationSchema>;

const Excluded = Type.Object({ invalid: Type.Integer({ minimum: 0 }), missingUpdate: Type.Integer({ minimum: 0 }), unmeasurable: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });

/** One probability range of one level, domain, policy version and Reviewer configuration: the mean saved prediction against the pass rate observed, with the sample it rests on. */
export const TesterEloCalibrationBucketSchema = Type.Object(
  {
    range: Type.Tuple([Type.Number(), Type.Number()]),
    level: Level,
    domain: Type.String(),
    policyVersion: Type.String(),
    /** The Reviewer configuration that judged the cases; null when none did (closed items, or cases with no evidence). */
    reviewerVersion: Type.Union([Type.String(), Type.Null()]),
    /** Mean of the predictions saved before the answers; null when the range has no case. */
    prediction: NullableNumber,
    /** Share of `pass` among the measured cases; null when the range has no case. */
    observedRate: NullableNumber,
    sampleSize: Type.Integer({ minimum: 0 }),
    status: Type.Union([Type.Literal('empty'), Type.Literal('insufficient'), Type.Literal('sufficient')]),
    sufficient: Type.Boolean(),
  },
  { additionalProperties: false },
);

export const TesterEloCalibrationGroupSchema = Type.Object(
  { level: Level, domain: Type.String(), policyVersion: Type.String(), reviewerVersion: Type.Union([Type.String(), Type.Null()]), measured: Type.Integer({ minimum: 0 }), excluded: Excluded },
  { additionalProperties: false },
);

/**
 * Saved Elo predictions against the pass rates observed (tester view). Never mixes levels, domains, policy versions or Reviewer configurations without saying so, never counts a
 * recalculation as a trial, and judges nothing: it declares empty or thin samples and leaves the reading to the tester.
 */
export const TesterEloCalibrationViewSchema = Type.Object(
  {
    version: Type.String(),
    /** Below this many measured cases a range is declared insufficient (initial value, not calibrated). */
    minSample: Type.Integer({ minimum: 1 }),
    buckets: Type.Array(TesterEloCalibrationBucketSchema),
    groups: Type.Array(TesterEloCalibrationGroupSchema),
    /** Totals of what stays out of the observed sample: not failures. */
    excluded: Excluded,
    /** More than one policy version is present: the groups are not comparable with each other. */
    mixedPolicyVersions: Type.Boolean(),
    /** More than one Reviewer configuration judged the cases: the groups are not comparable with each other. */
    mixedReviewerVersions: Type.Boolean(),
  },
  { additionalProperties: false },
);

export type TesterEloCalibrationView = Static<typeof TesterEloCalibrationViewSchema>;
export type TesterEloCalibrationBucket = Static<typeof TesterEloCalibrationBucketSchema>;

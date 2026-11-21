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

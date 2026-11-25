import { Type, type Static } from '@sinclair/typebox';

const NullableNumber = Type.Union([Type.Number(), Type.Null()]);
const NullableString = Type.Union([Type.String(), Type.Null()]);
/** A memory snapshot as persisted with its event (status, due date, stability, difficulty, card…): read as it was, never recomputed. */
const Memory = Type.Record(Type.String(), Type.Unknown());
const Snapshot = Type.Object({ eventId: Type.String({ format: 'uuid' }), eventSeq: Type.Integer({ minimum: 0 }), memory: Memory }, { additionalProperties: false });
const Group = Type.Object({ n: Type.Integer({ minimum: 0 }), recalled: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });
const Truncated = Type.Boolean({ description: 'The list holds only the most recent `listLimit` entries.' });

/** One target of the current roadmap: its FSRS memory now, its place in the review plan (another reading), the snapshots it went through. */
export const TesterMemoryTargetSchema = Type.Object({
  targetId: Type.String(),
  targetRevision: Type.String(),
  /** The current FSRS memory of the revision; `unknown` with nulls without observations. */
  fsrs: Type.Object({
    status: Type.String(), dueAt: NullableString, stability: NullableNumber, difficulty: NullableNumber, lastMemoryReviewAt: NullableString,
  }, { additionalProperties: false }),
  /** The learner's latest review plan proposes (or started) the target on `planDay`, for `reason`. A day of the plan, never a due date of the memory. */
  plan: Type.Union([Type.Object({
    planDay: Type.String(), planVersion: Type.Integer({ minimum: 1 }),
    reason: Type.Union([Type.Literal('due'), Type.Literal('needs_verification')]),
    reviewStatus: Type.Union([Type.Literal('proposed'), Type.Literal('started'), Type.Literal('completed')]),
  }, { additionalProperties: false }), Type.Null()]),
  /** The snapshots of the revision, oldest first (the most recent `listLimit`). */
  snapshots: Type.Array(Snapshot),
  snapshotsTruncated: Truncated,
}, { additionalProperties: false });

/** An answered administration with its three difficulties, from three sources. */
export const TesterMemoryAdministrationSchema = Type.Object({
  exerciseId: Type.String({ format: 'uuid' }),
  targetId: Type.String(),
  targetRevision: Type.String(),
  answeredAt: Type.String({ format: 'date-time' }),
  responseSeconds: Type.Number({ minimum: 0 }),
  difficulties: Type.Object({
    /** The item's Elo difficulty saved with the prediction, before the answer; null without a prediction. */
    exerciseElo: NullableNumber,
    /** The FSRS difficulty of the memory in the snapshot its evaluation wrote; null without one. */
    memoryFsrs: NullableNumber,
    /** What the learner declared; null if not declared. */
    perceived: NullableString,
  }, { additionalProperties: false }),
}, { additionalProperties: false });

const Count = Type.Integer({ minimum: 0 });
const ExclusionReason = Type.Union([
  Type.Literal('invalid_evidence'), Type.Literal('after_clarification'), Type.Literal('not_measured'), Type.Literal('uncounted_answer_between'),
  Type.Literal('no_next_recall'), Type.Literal('revision_changed'), Type.Literal('no_comparable_interval'),
]);

export const TesterEasyRecallObservationSchema = Type.Object({
  exerciseId: Type.String({ format: 'uuid' }),
  targetId: Type.String(),
  targetRevision: Type.String(),
  /** Context kept on every observation (storia 74): level and type of the item, FSRS policy of the answer's rating. */
  level: Type.Integer({ minimum: 1 }),
  exerciseType: NullableString,
  policyVersion: NullableString,
  group: Type.Union([Type.Literal('fast_easy'), Type.Literal('others')]),
  /** «Fast» against the item's estimated duration, or against the declared seconds when the item has no estimate. */
  fastBasis: Type.Union([Type.Literal('estimated_duration'), Type.Literal('fallback_seconds')]),
  fastLimitSeconds: Type.Number({ exclusiveMinimum: 0 }),
  intervalDays: Type.Number({ minimum: 0 }),
  recalled: Type.Boolean(),
  recallExerciseId: Type.String({ format: 'uuid' }),
  /** The snapshot in force before the recall (the latest of the target and revision before its evaluation); null in histories without one. */
  basedOn: Type.Union([Snapshot, Type.Null()]),
}, { additionalProperties: false });

/**
 * I19: memory and review plan of a project as its owner reads them in the tester view (enabled and on). FSRS state, FSRS due date and plan are three
 * readings; three difficulties keep three labels; the comparison of fast and easy answers reads recall only, never the Reviewer's calibration.
 */
export const TesterMemoryViewSchema = Type.Object({
  labels: Type.Object({
    fsrsStatus: Type.String(), fsrsDueAt: Type.String(), plannedFor: Type.String(),
    exerciseEloDifficulty: Type.String(), memoryFsrsDifficulty: Type.String(), perceivedDifficulty: Type.String(),
  }, { additionalProperties: false }),
  /** Ceiling of every list of the view; the aggregates of the comparison read the whole history. */
  listLimit: Type.Integer({ minimum: 1 }),
  targets: Type.Array(TesterMemoryTargetSchema),
  /** The most recent answers first. */
  administrations: Type.Array(TesterMemoryAdministrationSchema),
  administrationsTruncated: Truncated,
  easyComparison: Type.Object({
    version: Type.String(),
    /** «Fast» = delivered within this share of the item's estimated duration. */
    fastDurationFactor: Type.Number({ exclusiveMinimum: 0 }),
    /** Fallback limit for items without an estimated duration. */
    fastAnswerSeconds: Type.Number({ exclusiveMinimum: 0 }),
    /** Below this many answers in a group an interval is a small sample. */
    minSample: Type.Integer({ minimum: 1 }),
    definition: Type.Object({ fastEasy: Type.String(), others: Type.String(), comparableInterval: Type.String() }, { additionalProperties: false }),
    /** One interval per level, policy and days: never mixed in a difference. */
    intervals: Type.Array(Type.Object({
      level: Type.Integer({ minimum: 1 }), policyVersion: NullableString,
      days: Type.Tuple([Type.Number(), Type.Number()]), fastEasy: Group, others: Group, comparable: Type.Boolean(), difference: NullableNumber, smallSample: Type.Boolean(),
    }, { additionalProperties: false })),
    observations: Type.Array(TesterEasyRecallObservationSchema),
    observationsTruncated: Truncated,
    excluded: Type.Array(Type.Object({
      exerciseId: Type.String({ format: 'uuid' }), targetId: Type.String(),
      reason: ExclusionReason,
    }, { additionalProperties: false })),
    excludedTruncated: Truncated,
    /** Exclusions by reason over the whole history, also beyond the list. */
    excludedCounts: Type.Object({
      invalid_evidence: Count, after_clarification: Count, not_measured: Count, uncounted_answer_between: Count,
      no_next_recall: Count, revision_changed: Count, no_comparable_interval: Count,
    }, { additionalProperties: false }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export type TesterMemoryView = Static<typeof TesterMemoryViewSchema>;
export type TesterMemoryTarget = Static<typeof TesterMemoryTargetSchema>;

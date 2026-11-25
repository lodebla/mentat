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

export const TesterEasyRecallObservationSchema = Type.Object({
  exerciseId: Type.String({ format: 'uuid' }),
  targetId: Type.String(),
  targetRevision: Type.String(),
  group: Type.Union([Type.Literal('fast_easy'), Type.Literal('others')]),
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
    fastAnswerSeconds: Type.Number({ exclusiveMinimum: 0 }),
    definition: Type.Object({ fastEasy: Type.String(), others: Type.String(), comparableInterval: Type.String() }, { additionalProperties: false }),
    intervals: Type.Array(Type.Object({
      days: Type.Tuple([Type.Number(), Type.Number()]), fastEasy: Group, others: Group, comparable: Type.Boolean(), difference: NullableNumber,
    }, { additionalProperties: false })),
    observations: Type.Array(TesterEasyRecallObservationSchema),
    observationsTruncated: Truncated,
    excluded: Type.Array(Type.Object({
      exerciseId: Type.String({ format: 'uuid' }), targetId: Type.String(),
      reason: Type.Union([Type.Literal('not_memory_observation'), Type.Literal('no_next_recall'), Type.Literal('revision_changed'), Type.Literal('no_comparable_interval')]),
    }, { additionalProperties: false })),
    excludedTruncated: Truncated,
    /** Exclusions by reason over the whole history, also beyond the list. */
    excludedCounts: Type.Object({
      not_memory_observation: Type.Integer({ minimum: 0 }), no_next_recall: Type.Integer({ minimum: 0 }),
      revision_changed: Type.Integer({ minimum: 0 }), no_comparable_interval: Type.Integer({ minimum: 0 }),
    }, { additionalProperties: false }),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export type TesterMemoryView = Static<typeof TesterMemoryViewSchema>;
export type TesterMemoryTarget = Static<typeof TesterMemoryTargetSchema>;

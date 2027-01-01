import { Type, type Static } from '@sinclair/typebox';

const Count = Type.Integer({ minimum: 0 });
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);
const Strings = Type.Array(Type.String());
const Period = Type.Object({ from: Type.String(), to: Type.String() }, { additionalProperties: false });
const Denominator = Type.Object({ description: Type.String(), value: Count }, { additionalProperties: false });
const Unmeasured = Type.Object({ count: Count, description: Type.String() }, { additionalProperties: false });
const Origin = Type.Union([Type.Literal('path'), Type.Literal('demonstrated')]);

/** What the measures of a period read: the roadmap versions in force during it and the facts observed in it (I03, I24). */
export const MeasureContextSchema = Type.Object({
  domain: Type.String(),
  roadmapVersions: Strings,
  targetRevisions: Type.Array(Type.Object({ targetId: Type.String(), revision: Type.String(), requiredLevel: Type.Number() }, { additionalProperties: false })),
  /** Present only when the measured exercises cited a copy of the repository. */
  repositorySnapshotIds: Type.Optional(Strings),
  exerciseTypes: Strings,
  exerciseLevels: Strings,
  memoryPolicyVersions: Strings,
  reviewerVersions: Strings,
  policyVersions: Strings,
  engineVersions: Strings,
  modelConfigIds: Strings,
}, { additionalProperties: false });

/** What every measure, retention window and speed reading declares: definition, version, measurable period and context. */
const declarationProperties = {
  id: Type.String(),
  version: Type.String(),
  introducedAt: Type.String(),
  definition: Type.String(),
  period: Type.Object({ from: Type.String(), to: Type.String(), measurableFrom: Type.String(), neverCollectedBefore: Type.Boolean() }, { additionalProperties: false }),
  context: MeasureContextSchema,
};

export const MeasureSchema = Type.Object({
  ...declarationProperties,
  value: Type.Number(),
  denominator: Denominator,
  sampleSize: Count,
  /** Cases that could not be measured, never counted as failures. */
  unmeasured: Unmeasured,
  /** Present on the measures that split their value (e.g. path and demonstrated). */
  breakdown: Type.Optional(Type.Record(Type.String(), Type.Number())),
}, { additionalProperties: false });

const retentionProperties = {
  ...declarationProperties,
  days: Type.Number(),
  minDays: Type.Number(),
  maxDays: Type.Number(),
  sampleSize: Count,
  observedDelaysDays: Type.Array(Type.Number()),
  observedTargets: Count,
  notYetObservable: Count,
  inWindow: Count,
  pastWindow: Count,
  excluded: Type.Object({ differentRevision: Count, ineligible: Count, notActive: Count }, { additionalProperties: false }),
  denominator: Denominator,
};

/** A retention window (I07): the share of the eligible recalls that succeeded, or «non valutabile» without any, never zero. */
export const RetentionWindowSchema = Type.Union([
  Type.Object({ ...retentionProperties, status: Type.Literal('assessable'), successes: Count, failures: Count, rate: Type.Number() }, { additionalProperties: false }),
  Type.Object({ ...retentionProperties, status: Type.Literal('not_assessable'), successes: Type.Null(), failures: Type.Null(), rate: Type.Null() }, { additionalProperties: false }),
]);

/** Learning speed (I08): first milestones by week, attempts and calendar days to them, and the targets still in progress. */
export const VelocityReadingSchema = Type.Object({
  ...declarationProperties,
  domain: Type.String(),
  weeks: Type.Array(Type.Object({ weekStart: Type.String(), learnedTargets: Count, learnedConcepts: Count }, { additionalProperties: false })),
  firstMilestone: Type.Object({
    completed: Type.Object({
      firstMilestones: Count,
      sampleSize: Count,
      medianAttempts: NullableNumber,
      medianCalendarDays: NullableNumber,
      demonstrated: Count,
      unmeasured: Unmeasured,
      cases: Type.Array(Type.Object({
        targetId: Type.String(),
        conceptId: Type.Union([Type.String(), Type.Null()]),
        revision: Type.String(),
        requiredLevel: NullableNumber,
        origin: Origin,
        firstAttemptAt: Type.String(),
        learnedAt: Type.String(),
        attempts: Count,
        calendarDays: Type.Number(),
      }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    inProgress: Type.Array(Type.Object({
      targetId: Type.String(),
      conceptId: Type.Union([Type.String(), Type.Null()]),
      revision: Type.String(),
      requiredLevel: Type.Number(),
      attempts: Count,
      faced: Type.Boolean(),
      firstAttemptAt: Type.Union([Type.String(), Type.Null()]),
      calendarDaysSoFar: NullableNumber,
    }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  perimeter: Type.Object({
    directlyComparable: Type.Boolean(),
    roadmapVersions: Strings,
    addedTargetIds: Strings,
    removedTargetIds: Strings,
    note: Type.String(),
  }, { additionalProperties: false }),
  timeLabel: Type.String(),
}, { additionalProperties: false });

const Outcome = Type.Object({ targetId: Type.String(), success: Type.Boolean(), at: Type.String() }, { additionalProperties: false });

/** A review measure (I18): a share with its denominator; `value` is `null` when the denominator is zero, neither zero nor full. */
const reviewMeasureProperties = {
  id: Type.String(),
  version: Type.String(),
  introducedAt: Type.String(),
  definition: Type.String(),
  value: NullableNumber,
  denominator: Denominator,
  sampleSize: Count,
  unmeasured: Unmeasured,
  period: Period,
};
const ReasonCoverage = Type.Object({ needs: Count, verified: Count }, { additionalProperties: false });

/** I18: adherence to the historical daily plans, coverage of the real need and the learner's return, three readings kept apart. */
export const ReviewReadingSchema = Type.Object({
  adherence: Type.Object(reviewMeasureProperties, { additionalProperties: false }),
  coverage: Type.Object({
    ...reviewMeasureProperties,
    needTargetIds: Strings,
    verifiedTargetIds: Strings,
    notVerifiedTargetIds: Strings,
    byReason: Type.Object({ due: ReasonCoverage, reconfirm: ReasonCoverage }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  days: Type.Array(Type.Object({
    planDay: Type.String(),
    planVersion: Type.Number(),
    proposedTargetIds: Strings,
    completedTargetIds: Strings,
    notCompletedTargetIds: Strings,
    evaluatingTargetIds: Strings,
    notYetObservableTargetIds: Strings,
  }, { additionalProperties: false })),
  return: Type.Object({
    version: Type.String(),
    definition: Type.String(),
    firstSessionAt: Type.Union([Type.String(), Type.Null()]),
    sessionsPerWeek: Type.Array(Count),
    returnedInFirstWeek: Type.Union([Type.Literal('yes'), Type.Literal('no'), Type.Literal('not_yet_observable'), Type.Literal('no_sessions')]),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

const readingProperties = {
  calculatedAt: Type.String(),
  period: Period,
  measures: Type.Array(MeasureSchema),
  /** Historical progress at the end of the period: first-time milestones, never revoked by a new revision. */
  history: Type.Object({
    targets: Type.Array(Type.Object({ targetId: Type.String(), learnedAt: Type.String(), revision: Type.String(), origin: Origin }, { additionalProperties: false })),
    concepts: Type.Array(Type.Object({ conceptId: Type.String(), learnedAt: Type.String() }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  /** Current mastery on the current revisions, whatever the period. */
  currentMastery: Type.Array(Type.Object({
    targetId: Type.String(),
    revision: Type.String(),
    state: Type.Union([Type.Literal('mastered'), Type.Literal('to_reconfirm'), Type.Literal('learning'), Type.Literal('unseen')]),
  }, { additionalProperties: false })),
  observedRecall: Type.Object({
    targetIds: Strings,
    byConcept: Type.Array(Type.Object({ conceptId: Type.String(), learnedTargets: Count, verifiedTargets: Type.Array(Outcome), partial: Type.Boolean() }, { additionalProperties: false })),
    notLearned: Type.Array(Outcome),
    earlierRevisions: Type.Array(Type.Object({
      evidenceId: Type.String(), targetId: Type.String(), targetRevision: Type.String(), success: Type.Boolean(), at: Type.String(),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }),
  retention: Type.Object({
    windows: Type.Array(RetentionWindowSchema),
    withoutObservation: Count,
    outsideWindows: Type.Object({ observedDelaysDays: Type.Array(Type.Number()) }, { additionalProperties: false }),
  }, { additionalProperties: false }),
  velocity: VelocityReadingSchema,
  /** The FSRS estimate, never mixed with observed recall. */
  fsrs: Type.Array(Type.Object({
    targetId: Type.String(), targetRevision: Type.String(), status: Type.String(), dueAt: Type.Union([Type.String(), Type.Null()]),
  }, { additionalProperties: false })),
  /** Test accounts read their own reading, but their data never enters the real sample. */
  realSample: Type.Boolean(),
  /** `null` when the review reading is unavailable: the rest of the reading stays. */
  reviews: Type.Union([ReviewReadingSchema, Type.Null()]),
};

/** `GET /api/projects/:id/progress-reading[?from&to]` (I03): the learner's personal reading of a period. */
export const PersonalProgressReadingSchema = Type.Object(readingProperties, { additionalProperties: false });

/** Speed and recall of the same period side by side, from the reading itself (I24). */
export const ReadTogetherSchema = Type.Object({
  velocity: Type.Object({
    firstMilestones: Count, sampleSize: Count, medianAttempts: NullableNumber, medianCalendarDays: NullableNumber, inProgress: Count,
  }, { additionalProperties: false }),
  recall: Type.Object({
    learnedTargets: Count,
    verifiedTargets: Count,
    recalledTargets: Count,
    windows: Type.Array(Type.Object({
      days: Type.Number(),
      status: Type.Union([Type.Literal('assessable'), Type.Literal('not_assessable')]),
      successes: Type.Union([Count, Type.Null()]),
      failures: Type.Union([Count, Type.Null()]),
      denominator: Count,
    }, { additionalProperties: false })),
  }, { additionalProperties: false }),
}, { additionalProperties: false });

export const ComparisonDimensionSchema = Type.Union([
  Type.Literal('overlap'), Type.Literal('domain'), Type.Literal('revision'), Type.Literal('requiredLevel'), Type.Literal('exerciseType'),
  Type.Literal('exerciseLevel'), Type.Literal('perimeter'), Type.Literal('measureVersion'), Type.Literal('reviewerVersion'), Type.Literal('policyVersion'),
  Type.Literal('memoryPolicyVersion'), Type.Literal('engineVersion'), Type.Literal('modelConfig'), Type.Literal('repositorySnapshot'),
]);

/** One difference that limits the comparison: what each period read on that dimension, and the same in words. */
export const ComparisonDifferenceSchema = Type.Object({
  dimension: ComparisonDimensionSchema,
  first: Strings,
  second: Strings,
  text: Type.String(),
}, { additionalProperties: false });

/** A period of the comparison: the personal reading of its dates, with its project, domain and speed and recall read together. */
export const ComparedPeriodSchema = Type.Object({
  ...readingProperties,
  projectId: Type.String(),
  domain: Type.String(),
  readTogether: ReadTogetherSchema,
}, { additionalProperties: false });

/**
 * `GET /api/projects/:id/progress-comparison?firstFrom&firstTo&secondFrom&secondTo[&secondProjectId]` (I24): two periods of the learner's own
 * readings side by side, every difference that limits the comparison, and a descriptive interpretation.
 */
export const ProgressComparisonSchema = Type.Object({
  first: ComparedPeriodSchema,
  second: ComparedPeriodSchema,
  comparability: Type.Object({ directlyComparable: Type.Boolean(), differences: Type.Array(ComparisonDifferenceSchema) }, { additionalProperties: false }),
  interpretation: Type.String(),
}, { additionalProperties: false });

export type MeasureContext = Static<typeof MeasureContextSchema>;
export type Measure = Static<typeof MeasureSchema>;
export type RetentionWindow = Static<typeof RetentionWindowSchema>;
export type VelocityReading = Static<typeof VelocityReadingSchema>;
export type ReviewReading = Static<typeof ReviewReadingSchema>;
export type PersonalProgressReading = Static<typeof PersonalProgressReadingSchema>;
export type ReadTogether = Static<typeof ReadTogetherSchema>;
export type ComparisonDimension = Static<typeof ComparisonDimensionSchema>;
export type ComparisonDifference = Static<typeof ComparisonDifferenceSchema>;
export type ComparedPeriod = Static<typeof ComparedPeriodSchema>;
export type ProgressComparison = Static<typeof ProgressComparisonSchema>;

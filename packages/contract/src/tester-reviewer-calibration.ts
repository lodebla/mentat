import { Type, type Static } from '@sinclair/typebox';

const Count = Type.Integer({ minimum: 0 });
const OutcomeCounts = Type.Object({ pass: Count, partial: Count, fail: Count }, { additionalProperties: false });
const RerunReason = Type.Union([Type.Literal('set'), Type.Literal('model'), Type.Literal('prompt')]);

/** Agreement and leniency, or why there is no measure: never a positive outcome. */
export const ReviewerCalibrationEvaluationSchema = Type.Union([
  Type.Object({ status: Type.Literal('evaluable'), qwk: Type.Number(), meanLeniency: Type.Number() }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('not_evaluable'), reason: Type.Union([Type.Literal('too_few_cases'), Type.Literal('no_outcome_variety')]) }, { additionalProperties: false }),
]);

/** One approved Reviewer verification on a published reference set: counts and versions only, never a text of a case. */
export const ReviewerCalibrationResultSchema = Type.Object(
  {
    verificationId: Type.String({ format: 'uuid' }),
    setId: Type.String({ format: 'uuid' }),
    setVersion: Type.Integer({ minimum: 1 }),
    /** `<prompt>/<model>`, the same identity the Reviewer's grades carry. */
    reviewerVersion: Type.String(),
    promptVersion: Type.String(),
    modelConfigId: Type.String(),
    completedAt: Type.String({ format: 'date-time' }),
    audit: Type.Object({
      inflated: Count, comparable: Count, changed: Count,
      groups: Type.Array(Type.Object({ dimension: Type.Union([Type.Literal('domain'), Type.Literal('category')]), key: Type.String(),
        humanCases: Count, cases: Count, inflated: Count, comparable: Count, changed: Count,
        evaluation: ReviewerCalibrationEvaluationSchema }, { additionalProperties: false })),
    }, { additionalProperties: false }),
    sample: Type.Object(
      {
        /** Cases of the set pinned at acceptance. */
        caseCount: Count,
        /** Cases the Reviewer graded with a valid verdict: the only ones in the measure. */
        evaluableCases: Count,
        /** Categories of the cases of the set still known (an erased case leaves no category). */
        composition: Type.Record(Type.String(), Count),
        /** Human outcomes of the same cases. */
        humanOutcomes: OutcomeCounts,
        /** Reviewer outcomes of the graded cases. */
        reviewerOutcomes: OutcomeCounts,
        /** Not graded for technical reasons: separate from the `fail` outcomes. */
        technicalFailures: Type.Object({ unevaluable: Count, notRun: Count, unavailable: Count, invalidVerdict: Count }, { additionalProperties: false }),
        /** Cases erased (with their material) before they were run: neither graded nor failed. */
        erasedCases: Count,
      },
      { additionalProperties: false },
    ),
    evaluation: ReviewerCalibrationEvaluationSchema,
    /** Set, model or prompt changed since: the result does not hold for the current configuration and should be run again. */
    stale: Type.Boolean(),
    staleReasons: Type.Array(RerunReason),
  },
  { additionalProperties: false },
);

/**
 * I17: the calibration of the Reviewer against the reference set controlled by people (tester view). A reading, never a launcher or an
 * authorization: the Reviewer stays experimental while the independent check is incomplete, whatever the measures say.
 */
export const TesterReviewerCalibrationViewSchema = Type.Object(
  {
    reviewerStatus: Type.Literal('experimental'),
    independentVerification: Type.Literal('incomplete'),
    /** Initial operating criteria for the opening: a reference, not a gate. */
    openingReference: Type.Object(
      { responses: Type.Integer({ minimum: 1 }), domain: Type.Literal('main'), qwkMin: Type.Number(), leniencyMax: Type.Number(), independentVerification: Type.Boolean(), text: Type.String() },
      { additionalProperties: false },
    ),
    /** When a result is evaluable (`reviewerCalibrationMinimumCases`, two distinct human outcomes). */
    evaluability: Type.Object({ minimumCases: Type.Integer({ minimum: 1 }), requiresOutcomeVariety: Type.Literal(true), text: Type.String() }, { additionalProperties: false }),
    /** What a result run now would be bound to; null parts are not there yet (no set published, no Reviewer configured). */
    current: Type.Object(
      {
        /** Cases still present in the published set, independent of any run. No pending candidates. */
        humanCasesByDomain: Type.Record(Type.String(), Count),
        setId: Type.Union([Type.String({ format: 'uuid' }), Type.Null()]),
        setVersion: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
        reviewerVersion: Type.Union([Type.String(), Type.Null()]),
        promptVersion: Type.String(),
        modelConfigId: Type.Union([Type.String(), Type.Null()]),
      },
      { additionalProperties: false },
    ),
    /** The latest result no longer matches the current set, model or prompt. Nothing starts by itself. */
    rerunRequired: Type.Boolean(),
    rerunReasons: Type.Array(RerunReason),
    /** The most recent results first, at most `historyLimit`. */
    results: Type.Array(ReviewerCalibrationResultSchema),
    historyLimit: Type.Integer({ minimum: 1 }),
  },
  { additionalProperties: false },
);

export type ReviewerCalibrationEvaluation = Static<typeof ReviewerCalibrationEvaluationSchema>;
export type ReviewerCalibrationResult = Static<typeof ReviewerCalibrationResultSchema>;
export type TesterReviewerCalibrationView = Static<typeof TesterReviewerCalibrationViewSchema>;

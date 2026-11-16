import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });

/**
 * The learner's submission. The shape of `response` depends on the administered item and is validated
 * by the server against the item (closed answers by the engine's `ClosedAnswerSchema`, open ones by
 * `{ type: 'open_short', text }`). «Non lo so» is a first-class answer, never an empty response.
 */
export const ExerciseAnswerSchema = Type.Union([
  Type.Object({ kind: Type.Literal('dont_know') }, { additionalProperties: false }),
  Type.Object(
    {
      kind: Type.Literal('answer'),
      response: Type.Record(Type.String({ minLength: 1 }), Type.Unknown(), { minProperties: 1 }),
    },
    { additionalProperties: false },
  ),
]);

export const PerceivedDifficultyChoiceSchema = Type.Union([
  Type.Literal('easy'),
  Type.Literal('effortful'),
  Type.Literal('very_hard'),
  Type.Literal('cannot_say'),
]);

export const SubmitExerciseAnswerRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid, answer: ExerciseAnswerSchema },
  { additionalProperties: false },
);

export const CloseExerciseDifficultyRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid, choice: PerceivedDifficultyChoiceSchema },
  { additionalProperties: false },
);

export const RetryExerciseEvaluationRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid },
  { additionalProperties: false },
);

export const ReserveReviewBudgetRequestSchema = Type.Object(
  {
    commandId: UuidV7,
    day: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$', minLength: 10, maxLength: 10 }),
    seconds: Type.Integer({ minimum: 1, maximum: 86_400 }),
  },
  { additionalProperties: false },
);

const DifficultyRecordedSchema = Type.Object(
  {
    status: Type.Literal('recorded'),
    value: Type.Union([Type.Literal('easy'), Type.Literal('effortful'), Type.Literal('very_hard')]),
    reportedAt: IsoDateTime,
  },
  { additionalProperties: false },
);
const DifficultySkippedSchema = Type.Object(
  {
    status: Type.Literal('skipped'),
    reason: Type.Union([Type.Literal('cannot_say'), Type.Literal('dont_know')]),
    reportedAt: IsoDateTime,
  },
  { additionalProperties: false },
);
const ClosedDifficultySchema = Type.Union([DifficultyRecordedSchema, DifficultySkippedSchema]);

const exerciseCommon = {
  exerciseId: Uuid,
  projectId: Uuid,
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  item: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  version: Type.Integer({ minimum: 1 }),
};

const submitted = {
  answer: ExerciseAnswerSchema,
  answeredAt: IsoDateTime,
  workId: Uuid,
  evaluationRunId: Uuid,
};

export const ExerciseFailureReasonSchema = Type.Union([
  Type.Literal('provider_busy'),
  Type.Literal('quota_exhausted'),
  Type.Literal('reconnect_required'),
  Type.Literal('key_missing'),
  Type.Literal('key_unreadable'),
  Type.Literal('key_wrong'),
  Type.Literal('key_check_missing'),
  Type.Literal('secret_corrupt'),
  Type.Literal('misconfigured'),
  Type.Literal('provider_disclosure_required'),
  Type.Literal('limit_reached'),
  Type.Literal('interrupted'),
  Type.Literal('invalid_item'),
]);

/** Per-phase view of one administration. Solution, criteria and outcome exist only in `evaluated`. */
export const ExerciseViewSchema = Type.Union([
  Type.Object(
    { ...exerciseCommon, phase: Type.Literal('awaiting_answer'), shownAt: IsoDateTime },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...exerciseCommon,
      ...submitted,
      phase: Type.Literal('difficulty_pending'),
      difficulty: Type.Object({ status: Type.Literal('pending') }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { ...exerciseCommon, ...submitted, phase: Type.Literal('evaluating'), difficulty: ClosedDifficultySchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...exerciseCommon,
      ...submitted,
      phase: Type.Literal('evaluated'),
      difficulty: ClosedDifficultySchema,
      solution: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      memory: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      memorySnapshot: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      learning: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      evidence: Type.Object(
        {
          evidenceId: Uuid,
          outcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail')]),
          criteria: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), met: Type.Boolean() }, { additionalProperties: false })),
          recallOutcome: Type.Optional(Type.Union([Type.Literal('success'), Type.Literal('failure'), Type.Literal('not_measured'), Type.Null()])),
          fsrsRating: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(3), Type.Null()])),
          recallRuleVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          schedulerPolicyVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          engineVersion: Type.Optional(Type.String()),
          closedScorerVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          reviewerVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        },
        { additionalProperties: false },
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      ...exerciseCommon,
      ...submitted,
      phase: Type.Literal('error'),
      difficulty: ClosedDifficultySchema,
      failure: Type.Object({ reason: ExerciseFailureReasonSchema }, { additionalProperties: false }),
    },
    { additionalProperties: false },
  ),
]);

export const ReviewBudgetReservationViewSchema = Type.Object(
  {
    budgetId: Uuid,
    reservationId: Uuid,
    projectId: Uuid,
    day: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
    seconds: Type.Integer({ minimum: 1 }),
    budgetSeconds: Type.Integer({ minimum: 0 }),
    reservedSeconds: Type.Integer({ minimum: 0 }),
    remainingSeconds: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

export type ExerciseAnswer = Static<typeof ExerciseAnswerSchema>;
export type PerceivedDifficultyChoice = Static<typeof PerceivedDifficultyChoiceSchema>;
export type SubmitExerciseAnswerRequest = Static<typeof SubmitExerciseAnswerRequestSchema>;
export type CloseExerciseDifficultyRequest = Static<typeof CloseExerciseDifficultyRequestSchema>;
export type RetryExerciseEvaluationRequest = Static<typeof RetryExerciseEvaluationRequestSchema>;
export type ReserveReviewBudgetRequest = Static<typeof ReserveReviewBudgetRequestSchema>;
export type ExerciseView = Static<typeof ExerciseViewSchema>;
export type ReviewBudgetReservationView = Static<typeof ReviewBudgetReservationViewSchema>;

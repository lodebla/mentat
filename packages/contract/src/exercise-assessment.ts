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
  Type.Literal('skip'),
]);

const ConfidenceReport = Type.Union([Type.Integer({ minimum: 0, maximum: 100 }), Type.Literal('skip'), Type.Literal('cannot_say')]);

export const SubmitExerciseAnswerRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid, answer: ExerciseAnswerSchema, confidence: Type.Optional(ConfidenceReport) },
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

const UnrequestedCriterionIds = Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 4, uniqueItems: true });

/** «Contesta il voto»: the reason is optional. The grade is never rewritten; the evidence leaves the estimates. */
export const ContestEvaluationRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid, reason: Type.Optional(Type.String({ maxLength: 2_000 })), unrequestedCriterionIds: Type.Optional(UnrequestedCriterionIds) },
  { additionalProperties: false },
);

export const RetryContestationReplyRequestSchema = Type.Object(
  { commandId: UuidV7, exerciseId: Uuid, replyId: Uuid },
  { additionalProperties: false },
);

const ContestationReplySchema = Type.Union([
  Type.Object({ status: Type.Literal('pending') }, { additionalProperties: false }),
  Type.Object({ status: Type.Literal('answered'), message: Type.String({ minLength: 1, maxLength: 1_200 }) }, { additionalProperties: false }),
  Type.Object({ status: Type.Union([Type.Literal('failed'), Type.Literal('unavailable')]), replyId: Uuid }, { additionalProperties: false }),
]);

/** «La domanda non è chiara»: the learner's question is required; the draft is kept as it is. */
export const AskExerciseClarificationRequestSchema = Type.Object(
  {
    commandId: UuidV7,
    exerciseId: Uuid,
    question: Type.String({ minLength: 1, maxLength: 2_000, pattern: '\\S' }),
    draft: Type.String({ maxLength: 20_000 }),
  },
  { additionalProperties: false },
);

/** One clarification round: the question, the Tutor's single explanation and their instants. */
export const ExerciseClarificationViewSchema = Type.Object(
  {
    clarificationId: Uuid,
    round: Type.Integer({ minimum: 1 }),
    question: Type.String({ minLength: 1 }),
    status: Type.Union([Type.Literal('pending'), Type.Literal('explained'), Type.Literal('failed')]),
    explanation: Type.Optional(Type.String()),
    askedAt: IsoDateTime,
    explainedAt: Type.Optional(IsoDateTime),
  },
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
    reason: Type.Union([Type.Literal('skip'), Type.Literal('cannot_say'), Type.Literal('dont_know'), Type.Literal('not_asked'), Type.Literal('superseded')]),
    reportedAt: IsoDateTime,
  },
  { additionalProperties: false },
);
const ClosedDifficultySchema = Type.Union([DifficultyRecordedSchema, DifficultySkippedSchema]);

const LearnerOptionSchema = Type.Object({
  id: Type.String(), text: Type.String(), codeRef: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
}, { additionalProperties: false });
export const LearnerExerciseItemSchema = Type.Object({
  itemId: Type.String(), version: Type.Integer({ minimum: 1 }),
  type: Type.Union([Type.Literal('multiple_choice'), Type.Literal('true_false'), Type.Literal('matching'), Type.Literal('completion'), Type.Literal('open_short')]),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  prompt: Type.String(), estimatedDurationSeconds: Type.Integer({ minimum: 1 }),
  snapshotId: Type.Optional(Type.String()),
  /** Lines the exercise cites, embedded when the item was prepared: from the copy `snapshotId`, or from an attachment whose identity `source` keeps. The exercise needs no source. */
  codeExcerpts: Type.Optional(Type.Array(Type.Object({
    path: Type.String(), startLine: Type.Integer({ minimum: 1 }), endLine: Type.Integer({ minimum: 1 }), content: Type.String(),
    source: Type.Optional(Type.Object({ sourceKind: Type.Literal('attachment'), attachmentId: Type.String(), digest: Type.String(), derivation: Type.Literal('quoted_passage') }, { additionalProperties: false })),
  }, { additionalProperties: false }))),
  artifacts: Type.Optional(Type.Array(Type.Object({ type: Type.String(), goal: Type.String(), semanticSummary: Type.Optional(Type.String()), svg: Type.Optional(Type.String()) }, { additionalProperties: false }))),
  multiple: Type.Optional(Type.Boolean()),
  instruction: Type.Optional(Type.Literal('Seleziona tutte le risposte corrette')),
  options: Type.Optional(Type.Array(LearnerOptionSchema)),
  leftItems: Type.Optional(Type.Array(LearnerOptionSchema)),
  rightOptions: Type.Optional(Type.Array(LearnerOptionSchema)),
  spaces: Type.Optional(Type.Array(Type.Object({ id: Type.String(), options: Type.Optional(Type.Array(LearnerOptionSchema)) }, { additionalProperties: false }))),
}, { additionalProperties: false });
export type LearnerExerciseItem = Static<typeof LearnerExerciseItemSchema>;

/** Why the code chose this exercise: stored with the administration, before the answer, and never rebuilt from the outcome. No item content, solution or rating (Elo stays private). */
export const ExerciseSelectionRecordSchema = Type.Object({
  policyVersion: Type.String({ minLength: 1 }),
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
  recentEvidenceIds: Type.Array(Type.String({ minLength: 1 })),
  learnerRequest: Type.Union([
    Type.Object({ status: Type.Literal('none') }, { additionalProperties: false }),
    Type.Object({ status: Type.Literal('verified'), kind: Type.String(), quote: Type.String() }, { additionalProperties: false }),
    Type.Object({ status: Type.Literal('ignored'), kind: Type.String(), quote: Type.String(), reason: Type.Literal('quote_not_found') }, { additionalProperties: false }),
  ]),
  requestedBand: Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('hard'), Type.Null()]),
  /** Absent in decisions stored by the first policy version. */
  availability: Type.Optional(Type.Union([Type.Literal('requested_band'), Type.Literal('band_unavailable'), Type.Literal('no_new_item'), Type.Literal('no_eligible_item'), Type.Literal('verification_unavailable'), Type.Null()])),
  ruleApplied: Type.String({ minLength: 1 }),
  notes: Type.Array(Type.String()),
  /** The item chosen, by identity and version. */
  candidateItemId: Type.Optional(Type.String()),
  candidatePoolItemVersion: Type.Optional(Type.String()),
  selectedBand: Type.Optional(Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('hard')])),
}, { additionalProperties: false });
export type ExerciseSelectionRecord = Static<typeof ExerciseSelectionRecordSchema>;

const exerciseCommon = {
  exerciseId: Uuid,
  projectId: Uuid,
  sessionId: Type.Optional(Type.Union([Uuid, Type.Null()])),
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  item: Type.Optional(LearnerExerciseItemSchema),
  selfAssessment: Type.Optional(Type.Union([Type.Literal('difficulty'), Type.Literal('confidence')])),
  difficultyNotice: Type.Optional(Type.Literal('band_unavailable')),
  selection: Type.Optional(ExerciseSelectionRecordSchema),
  version: Type.Integer({ minimum: 1 }),
  /** The sequence of the event that administered it: where the exercise stands among the entries of the conversation. Absent in that very event. */
  administeredSeq: Type.Optional(Type.Integer({ minimum: 1 })),
  /** The same question asked again after an answer «In parte», only for the points it missed (`requests`, in the words of the question); the others stay met. */
  completes: Type.Optional(Type.Object({
    exerciseId: Uuid,
    keptCriterionIds: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    requests: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  }, { additionalProperties: false })),
  /** Clarification rounds of this administration, oldest first; absent when there were none. */
  clarifications: Type.Optional(Type.Array(ExerciseClarificationViewSchema)),
};

const submitted = {
  answer: ExerciseAnswerSchema,
  /** A number predicts the score only on a confidence turn. Unassigned A04 numbers are probabilities of a correct answer. */
  confidence: Type.Optional(Type.Union([ConfidenceReport, Type.Literal('not_asked')])),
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

/** Learner-facing wording of every technical failure: never a grade, always retryable on the same answer. */
export const EXERCISE_FAILURE_MESSAGE = 'Valutazione non disponibile: non è un tuo errore';
export const EXERCISE_RETRY_LABEL = 'Riprova valutazione';
export const EXERCISE_CONTESTED_MESSAGE = 'Contestato: non conta nelle stime; riceverai un altro esercizio su questo punto';
export const EXERCISE_SCOPE_MESSAGE = 'Contestato: il voto resta nello storico e non conta nelle stime. Questa prova non basta per stabilire che cosa sai fare sui punti segnalati.';

/** Per-phase view of one administration. Solution, criteria and outcome exist only in `evaluated`. */
export const ExerciseViewSchema = Type.Union([
  Type.Object(
    {
      ...exerciseCommon,
      phase: Type.Literal('awaiting_answer'),
      shownAt: IsoDateTime,
      /** Present while a clarification round waits for its explanation: answer commands are paused. */
      subphase: Type.Optional(Type.Literal('clarification')),
      /** The draft saved when the learner last asked for a clarification, returned intact. */
      draft: Type.Optional(Type.String()),
    },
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
      // The outcome came in while the learner was on another node: it is shown as such when the node is resumed.
      arrivedWhileAway: Type.Optional(Type.Literal(true)),
      /** The learner contested this grade: it stays as it was, outside the estimates (§4.8). */
      contestation: Type.Optional(Type.Object({
        eventId: Uuid,
        contestedAt: IsoDateTime,
        reason: Type.Union([Type.String(), Type.Null()]),
        message: Type.Union([Type.Literal(EXERCISE_CONTESTED_MESSAGE), Type.Literal(EXERCISE_SCOPE_MESSAGE)]),
        unrequestedCriterionIds: Type.Optional(UnrequestedCriterionIds),
        reply: Type.Optional(ContestationReplySchema),
        /**
         * Where the case stands in the Reviewer's reference queue (I15): it waits for an independent human evaluation and is never an
         * expected verdict by itself. Absent from facts saved before I15.
         */
        referenceStatus: Type.Optional(Type.Union([
          Type.Literal('awaiting_human_review'),
          Type.Literal('labeled'),
          Type.Literal('validated'),
          Type.Literal('excluded'),
        ])),
        /**
         * I22: why an `excluded` case left the queue when no decision did: `copy_expired`, the Content copy that carried it expired with the
         * telemetry (90 days), so a human review is no longer possible. Absent otherwise.
         */
        referenceStatusReason: Type.Optional(Type.Literal('copy_expired')),
      }, { additionalProperties: false })),
      solution: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      memory: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      memorySnapshot: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      learning: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
      evidence: Type.Object(
        {
          evidenceId: Uuid,
          outcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail')]),
          criteria: Type.Array(Type.Object({ id: Type.String({ minLength: 1 }), met: Type.Boolean() }, { additionalProperties: false })),
          detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
          recallOutcome: Type.Optional(Type.Union([Type.Literal('success'), Type.Literal('failure'), Type.Literal('not_measured'), Type.Null()])),
          fsrsRating: Type.Optional(Type.Union([Type.Literal(1), Type.Literal(3), Type.Null()])),
          recallRuleVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          schedulerPolicyVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          engineVersion: Type.Optional(Type.String()),
          closedScorerVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          reviewerVersion: Type.Optional(Type.Union([Type.String(), Type.Null()])),
          afterClarification: Type.Optional(Type.Boolean()),
          /** The repository copy shown with the administration: the evidence stays bound to it after an update (absent without a copy). */
          snapshotId: Type.Optional(Type.String({ minLength: 1 })),
          /** The outcome in words, never colour alone; «Non lo so» is never called «Errata». */
          label: Type.Optional(Type.String()),
          note: Type.Optional(Type.String()),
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
      failure: Type.Object({
        reason: ExerciseFailureReasonSchema,
        message: Type.Literal(EXERCISE_FAILURE_MESSAGE),
        retryLabel: Type.Literal(EXERCISE_RETRY_LABEL),
      }, { additionalProperties: false }),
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
export type ContestEvaluationRequest = Static<typeof ContestEvaluationRequestSchema>;
export type RetryContestationReplyRequest = Static<typeof RetryContestationReplyRequestSchema>;
export type ReserveReviewBudgetRequest = Static<typeof ReserveReviewBudgetRequestSchema>;
export type ExerciseView = Static<typeof ExerciseViewSchema>;
export type AskExerciseClarificationRequest = Static<typeof AskExerciseClarificationRequestSchema>;
export type ExerciseClarificationView = Static<typeof ExerciseClarificationViewSchema>;
export type ReviewBudgetReservationView = Static<typeof ReviewBudgetReservationViewSchema>;

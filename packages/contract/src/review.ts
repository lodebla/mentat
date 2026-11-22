import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });
const CalendarDay = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' });
const Level = Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]);

/** Why a target is in the plan: a reconfirmation comes before every due review. */
export const ReviewReasonSchema = Type.Union([Type.Literal('needs_verification'), Type.Literal('due')]);

export const ReviewPlanItemSchema = Type.Object({
  targetId: Type.String({ minLength: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
  conceptId: Type.String({ minLength: 1 }),
  level: Level,
  reason: ReviewReasonSchema,
  estimatedDurationSeconds: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const ReviewStatusSchema = Type.Union([Type.Literal('proposed'), Type.Literal('started'), Type.Literal('completed')]);

/** The share of the day's plan for one project: its proposal, or the review already started or completed that day. */
export const ReviewPlanProjectSchema = Type.Object({
  projectId: Uuid,
  reviewId: Uuid,
  status: ReviewStatusSchema,
  estimatedSeconds: Type.Integer({ minimum: 0 }),
  items: Type.Array(ReviewPlanItemSchema),
}, { additionalProperties: false });

/**
 * `GET /api/review-plan`: the learner's plan for today, one budget for every project. The ordinary view shows the plan only: the
 * targets left in the queue stay in the stored need for the metrics, never here.
 */
export const ReviewPlanViewSchema = Type.Object({
  version: Type.Integer({ minimum: 1 }),
  planDay: CalendarDay,
  calculatedAt: IsoDateTime,
  budgetSeconds: Type.Integer({ minimum: 0 }),
  timeZone: Type.String({ minLength: 1 }),
  totalEstimatedSeconds: Type.Integer({ minimum: 0 }),
  projects: Type.Array(ReviewPlanProjectSchema),
}, { additionalProperties: false });

export const SetReviewDurationRequestSchema = Type.Object({
  commandId: UuidV7,
  /** «Durata preferita delle review». */
  minutes: Type.Integer({ minimum: 1, maximum: 240 }),
}, { additionalProperties: false });

/** Receipt of a command of the learner that belongs to no project. */
export const LearnerCommandReceiptSchema = Type.Object({
  status: Type.Literal('completed'),
  commandId: UuidV7,
  /** The plan version current once the command applied. */
  planVersion: Type.Integer({ minimum: 1 }),
  completedAt: IsoDateTime,
}, { additionalProperties: false });

export const StartReviewRequestSchema = Type.Object({
  commandId: UuidV7,
  /** The plan version the learner saw: a later version answers 409 `stale`. */
  expectedPlanVersion: Type.Integer({ minimum: 1 }),
  /** «Rispondo “Non lo so” e inizio la review»: the open exercise of the session being left, answered with that explicit choice only. */
  dontKnowExerciseId: Type.Optional(Uuid),
}, { additionalProperties: false });

/** «Prossimo ripasso». */
export const NextReviewRequestSchema = Type.Object({
  commandId: UuidV7,
  reviewId: Uuid,
  expectedVersion: Type.Integer({ minimum: 1 }),
}, { additionalProperties: false });

/**
 * One planned item as the review session shows it. `verified`: an outcome that measured the target; `not_measured`: answered, but the
 * outcome does not measure (evaluation failure, contested, recall not measured); `pending`: still ahead; `not_done`: the review closed
 * without it.
 */
export const ReviewItemStateSchema = Type.Union([
  Type.Literal('current'),
  Type.Literal('evaluating'),
  Type.Literal('verified'),
  Type.Literal('not_measured'),
  Type.Literal('pending'),
  Type.Literal('not_done'),
]);

export const ReviewSessionItemSchema = Type.Object({
  ...ReviewPlanItemSchema.properties,
  state: ReviewItemStateSchema,
  exerciseId: Type.Union([Uuid, Type.Null()]),
}, { additionalProperties: false });

export const ReviewEndReasonSchema = Type.Union([Type.Literal('plan_completed'), Type.Literal('no_item_fits')]);

/** The project's latest review session: what «Review · 2 di 4 · circa 4 min» and «Review di oggi fatte» are drawn from. */
export const ReviewSessionViewSchema = Type.Object({
  reviewId: Uuid,
  sessionId: Uuid,
  planDay: CalendarDay,
  status: Type.Union([Type.Literal('started'), Type.Literal('completed')]),
  version: Type.Integer({ minimum: 1 }),
  /** Planned items reached so far; the current one while started. */
  position: Type.Integer({ minimum: 0 }),
  estimatedSeconds: Type.Integer({ minimum: 0 }),
  currentExerciseId: Type.Union([Uuid, Type.Null()]),
  endReason: Type.Union([ReviewEndReasonSchema, Type.Null()]),
  items: Type.Array(ReviewSessionItemSchema),
  /** The study session the review interrupted: «Riprendi la sessione su X». */
  resumeSession: Type.Union([Type.Object({ sessionId: Uuid, nodeId: Type.String({ minLength: 1 }) }, { additionalProperties: false }), Type.Null()]),
}, { additionalProperties: false });

export type ReviewReason = Static<typeof ReviewReasonSchema>;
export type ReviewPlanItem = Static<typeof ReviewPlanItemSchema>;
export type ReviewPlanProject = Static<typeof ReviewPlanProjectSchema>;
export type ReviewPlanView = Static<typeof ReviewPlanViewSchema>;
export type SetReviewDurationRequest = Static<typeof SetReviewDurationRequestSchema>;
export type LearnerCommandReceipt = Static<typeof LearnerCommandReceiptSchema>;
export type StartReviewRequest = Static<typeof StartReviewRequestSchema>;
export type NextReviewRequest = Static<typeof NextReviewRequestSchema>;
export type ReviewItemState = Static<typeof ReviewItemStateSchema>;
export type ReviewSessionItem = Static<typeof ReviewSessionItemSchema>;
export type ReviewSessionView = Static<typeof ReviewSessionViewSchema>;

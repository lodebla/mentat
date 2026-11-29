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

export const ReviewModeSchema = Type.Union([Type.Literal('ordinary'), Type.Literal('quick'), Type.Literal('voluntary')]);

/**
 * One review session of the day as the plan lists it and the facts that started it record it. The ordinary plan, the quick session and
 * a voluntary continuation stay distinct, each with the time it was given, the time it was estimated and the reviews it holds.
 */
export const ReviewSessionSummarySchema = Type.Object({
  sessionId: Uuid,
  projectId: Uuid,
  mode: ReviewModeSchema,
  status: Type.Union([Type.Literal('active'), Type.Literal('completed')]),
  budgetSeconds: Type.Integer({ minimum: 0 }),
  estimatedDurationSeconds: Type.Integer({ minimum: 0 }),
  /** A voluntary continuation passes the day's budget, and says so. */
  budgetExceeded: Type.Boolean(),
  budgetNotice: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  targetIds: Type.Array(Type.String({ minLength: 1 })),
  reviewIds: Type.Array(Uuid),
  startedAt: IsoDateTime,
  parentSessionId: Type.Optional(Uuid),
}, { additionalProperties: false });

/** «Spiegami di nuovo questo»: before the next trial the code chose, after two non-pass outcomes on the same target and level (E20, V05). */
export const ExplainAgainOfferSchema = Type.Object({
  label: Type.Literal('Spiegami di nuovo questo'),
  targetId: Type.String(),
  targetRevision: Type.String(),
  level: Level,
}, { additionalProperties: false });

/** A session of today's plan, with the offer that stands before its next trial (null while a trial is open, or with no offer). */
export const ReviewPlanSessionSchema = Type.Object({
  ...ReviewSessionSummarySchema.properties,
  explainAgain: Type.Union([ExplainAgainOfferSchema, Type.Null()]),
}, { additionalProperties: false });

/**
 * The persistent fact of one plan version for a project: its proposed targets and estimates, the budget and the zone. V07: the version
 * built at a return names it (`trigger: 'reentry'`, `reentryEventId`); facts written before V07 have neither and stay valid. V09: the
 * versions of the days a return's distribution covers name that return too, and the one opening such a day says
 * `trigger: 'reentry_distribution'`. V14: the version a memory policy migration regenerates says `trigger: 'policy_migration'`.
 */
export const ReviewPlanVersionedDataSchema = Type.Object({
  version: Type.Integer({ minimum: 1 }),
  planDay: CalendarDay,
  calculatedAt: IsoDateTime,
  budgetSeconds: Type.Integer({ minimum: 0 }),
  timeZone: Type.String({ minLength: 1 }),
  trigger: Type.Union([Type.Literal('new_day'), Type.Literal('facts_changed'), Type.Literal('duration_changed'), Type.Literal('reentry'), Type.Literal('reentry_distribution'), Type.Literal('policy_migration')]),
  reentryEventId: Type.Optional(Uuid),
  estimatedSeconds: Type.Integer({ minimum: 0 }),
  items: Type.Array(ReviewPlanItemSchema),
}, { additionalProperties: false });

/**
 * V14 `memory_policy_migrated`: the project's memory moved to the FSRS policy `policyVersion`, registered by `mentat update`. The
 * snapshots of every target revision recalculated with it refer to this fact; evidence, ratings and earlier snapshots are untouched.
 */
export const MemoryPolicyMigratedDataSchema = Type.Object({
  policyVersion: Type.String({ minLength: 1 }),
  previousPolicyVersion: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

/**
 * V07 `review_reentry_recorded`: the return after a significant pause, in the log of the project of the learner's last effective study
 * activity. One per such activity: the plan version built for it, and the reference node whose prerequisites it puts first (null when
 * the activity names no single concept).
 */
export const ReviewReentryRecordedDataSchema = Type.Object({
  eventId: Uuid,
  occurredAt: IsoDateTime,
  referenceActivityId: Uuid,
  referenceProjectId: Uuid,
  referenceNodeId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  planVersion: Type.Integer({ minimum: 1 }),
  planDay: CalendarDay,
}, { additionalProperties: false });

/**
 * V09 `review_reentry_distributed`: where a return's residual reviews go once a sample is graded, for this project: the days of the
 * horizon after the outcome with the targets placed on each, and the targets left in the queue beyond it. A later outcome publishes a
 * new one (`eventId` of the distribution, the same in every project it concerns); the last one counts, the earlier stay in the history.
 */
export const ReviewReentryDistributedDataSchema = Type.Object({
  eventId: Uuid,
  reentryEventId: Uuid,
  horizonDays: Type.Integer({ minimum: 1 }),
  days: Type.Array(Type.Object({
    planDay: CalendarDay,
    targetIds: Type.Array(Type.String({ minLength: 1 })),
    estimatedSeconds: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
  deferredTargetIds: Type.Array(Type.String({ minLength: 1 })),
}, { additionalProperties: false });

/**
 * V07: the return that ordered today's plan, with no label of its own in the ordinary view: only the reason of the order («Partendo da
 * ciò che serve per Join.»), null when the plan does not start from the reference node's prerequisites.
 */
export const ReviewPlanReentrySchema = Type.Object({
  eventId: Uuid,
  occurredAt: IsoDateTime,
  referenceProjectId: Uuid,
  referenceNodeId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  orderReason: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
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
  /**
   * Why the day offers no review at all, when it offers none, read from the queue as it is now: `queue_empty` (nothing needs review),
   * `over_budget` (reviews are ready, none fits the day's time) or `no_exercises` (something needs review but no ready exercise serves
   * it yet). Null when the plan has any project, started, completed or proposed.
   */
  emptyReason: Type.Union([Type.Literal('queue_empty'), Type.Literal('over_budget'), Type.Literal('no_exercises'), Type.Null()]),
  /** The quick session can be asked for whenever the learner has a project: with nothing to review it says so. */
  quickReviewAvailable: Type.Boolean(),
  /** Project for the lampo command: open lampo, queue head, or a live project to explain an empty queue. */
  quickReviewProjectId: Type.Union([Uuid, Type.Null()]),
  /** Today's review sessions, whatever their mode; the plan above is the ordinary one only. */
  sessions: Type.Array(ReviewPlanSessionSchema),
  /** V07: the return after a significant pause that ordered today's plan; null on every other day. */
  reentry: Type.Union([ReviewPlanReentrySchema, Type.Null()]),
  /** V10: the learner's saved «se… allora» plan, shown in one line with «Modifica»; null when there is none (also after «Non ora»). */
  returnPlan: Type.Union([Type.Object({ text: Type.String({ minLength: 1, maxLength: 200 }), updatedAt: IsoDateTime }, { additionalProperties: false }), Type.Null()]),
  /**
   * V11: the projects whose other reviews the last distribution of the learner's latest return (V09) spreads, with the concepts placed
   * within the horizon («nei prossimi giorni») apart from those left in the queue beyond it: what the review says in words. Present on
   * the day of the return and on the day a late grade distributes them; empty otherwise. Nothing here counts days, missed reviews or a
   * backlog.
   */
  distributedReviews: Type.Array(Type.Object({
    projectId: Uuid,
    conceptIds: Type.Array(Type.String({ minLength: 1 })),
    deferredConceptIds: Type.Array(Type.String({ minLength: 1 })),
  }, { additionalProperties: false })),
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

/** «Sessione lampo»: two minutes, from the head of the queue of the first project. */
export const StartQuickReviewRequestSchema = Type.Object({
  commandId: UuidV7,
  dontKnowExerciseId: Type.Optional(Uuid),
}, { additionalProperties: false });

/** «Ripassa ancora»: the explicit choice to review more after a completed review session. */
export const ContinueReviewRequestSchema = Type.Object({
  commandId: UuidV7,
  reviewSessionId: Uuid,
  dontKnowExerciseId: Type.Optional(Uuid),
}, { additionalProperties: false });

const OfferReceiptCommon = {
  status: Type.Literal('completed'),
  commandId: UuidV7,
  projectId: Uuid,
  seq: Type.Integer({ minimum: 0 }),
  completedAt: IsoDateTime,
};

/** An offer either starts a session or says in words that nothing eligible exists, creating nothing. */
export const ReviewOfferReceiptSchema = Type.Union([
  Type.Object({
    ...OfferReceiptCommon,
    outcome: Type.Literal('started'),
    refs: Type.Record(Type.String(), Type.String()),
    budgetSeconds: Type.Integer({ minimum: 0 }),
    estimatedDurationSeconds: Type.Integer({ minimum: 0 }),
    targetIds: Type.Array(Type.String({ minLength: 1 })),
    reviewIds: Type.Array(Uuid),
  }, { additionalProperties: false }),
  Type.Object({ ...OfferReceiptCommon, outcome: Type.Literal('no_eligible_review'), message: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
]);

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
  mode: ReviewModeSchema,
  planDay: CalendarDay,
  status: Type.Union([Type.Literal('started'), Type.Literal('completed')]),
  version: Type.Integer({ minimum: 1 }),
  /** Planned items reached so far; the current one while started. A review that starts on an offer has not reached its first trial yet. */
  position: Type.Integer({ minimum: 0 }),
  estimatedSeconds: Type.Integer({ minimum: 0 }),
  currentExerciseId: Type.Union([Uuid, Type.Null()]),
  endReason: Type.Union([ReviewEndReasonSchema, Type.Null()]),
  items: Type.Array(ReviewSessionItemSchema),
  /** The study session the review interrupted: «Riprendi la sessione su X». */
  resumeSession: Type.Union([Type.Object({ sessionId: Uuid, nodeId: Type.String({ minLength: 1 }) }, { additionalProperties: false }), Type.Null()]),
  /**
   * V05: the offer before the next planned trial, while no trial is open. Absent in the facts recorded before V05, which stay readable;
   * the current view always carries it (null without an offer).
   */
  explainAgain: Type.Optional(Type.Union([ExplainAgainOfferSchema, Type.Null()])),
}, { additionalProperties: false });

export type ReviewReason = Static<typeof ReviewReasonSchema>;
export type ReviewPlanItem = Static<typeof ReviewPlanItemSchema>;
export type ReviewPlanProject = Static<typeof ReviewPlanProjectSchema>;
export type ReviewPlanView = Static<typeof ReviewPlanViewSchema>;
export type ReviewPlanReentry = Static<typeof ReviewPlanReentrySchema>;
export type ReviewReentryRecordedData = Static<typeof ReviewReentryRecordedDataSchema>;
export type ReviewReentryDistributedData = Static<typeof ReviewReentryDistributedDataSchema>;
export type SetReviewDurationRequest = Static<typeof SetReviewDurationRequestSchema>;
export type LearnerCommandReceipt = Static<typeof LearnerCommandReceiptSchema>;
export type StartReviewRequest = Static<typeof StartReviewRequestSchema>;
export type ReviewMode = Static<typeof ReviewModeSchema>;
export type ReviewSessionSummary = Static<typeof ReviewSessionSummarySchema>;
export type StartQuickReviewRequest = Static<typeof StartQuickReviewRequestSchema>;
export type ContinueReviewRequest = Static<typeof ContinueReviewRequestSchema>;
export type ReviewOfferReceipt = Static<typeof ReviewOfferReceiptSchema>;
export type NextReviewRequest = Static<typeof NextReviewRequestSchema>;
export type ReviewItemState = Static<typeof ReviewItemStateSchema>;
export type ReviewSessionItem = Static<typeof ReviewSessionItemSchema>;
export type ReviewSessionView = Static<typeof ReviewSessionViewSchema>;
export type ExplainAgainOffer = Static<typeof ExplainAgainOfferSchema>;
export type ReviewPlanSession = Static<typeof ReviewPlanSessionSchema>;

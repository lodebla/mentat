import { Type, type Static } from '@sinclair/typebox';
import { ExerciseViewSchema } from './exercise-assessment';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });

export const LearningSessionStatusSchema = Type.Union([Type.Literal('active'), Type.Literal('suspended')]);
/** `review`: a session started by the day's review plan; it serves only the plan's reviews. */
export const LearningSessionKindSchema = Type.Union([Type.Literal('study'), Type.Literal('review')]);

export const LearningSessionSchema = Type.Object(
  {
    sessionId: Uuid,
    /** The node of the session now: a study chat can move from node to node (ONECHAT); a review follows its current item. */
    nodeId: Type.String({ minLength: 1, maxLength: 128, pattern: '\\S' }),
    /** ONECHAT: the nodes a study chat touched, in order (a node it came back to appears again); absent while it stayed on one node. */
    nodes: Type.Optional(Type.Array(Type.String(), { minItems: 2 })),
    status: LearningSessionStatusSchema,
    kind: LearningSessionKindSchema,
    activationVersion: Type.Integer({ minimum: 1 }),
    startedAt: IsoDateTime,
    activatedAt: IsoDateTime,
    suspendedAt: Type.Optional(IsoDateTime),
    /** A suspended session's administrations whose outcome concluded after it was suspended: «N esiti da vedere» on its node, until it is resumed. */
    outcomesToSee: Type.Optional(Type.Array(Uuid, { minItems: 1 })),
    activities: Type.Array(ExerciseViewSchema),
  },
  { additionalProperties: false },
);

const PrerequisiteReadinessSchema = Type.Object({
  conceptId: Type.String(),
  targetCount: Type.Integer({ minimum: 0 }),
  attemptedTargetCount: Type.Integer({ minimum: 0 }),
  learnedTargetCount: Type.Integer({ minimum: 0 }),
  requiredLearnedTargetCount: Type.Integer({ minimum: 0 }),
  pretestClassification: Type.Union([
    Type.Literal('verified_l2'), Type.Literal('presumed_known'),
    Type.Literal('needs_check'), Type.Literal('unassessed'), Type.Null(),
  ]),
}, { additionalProperties: false });
export const NodeAvailabilitySchema = Type.Object({
  conceptId: Type.String(),
  availability: Type.Union([Type.Literal('available'), Type.Literal('available_relaxed'), Type.Literal('locked')]),
  /** The engine's recommendation, distinct from access already granted by the learner's choice. */
  recommendation: Type.Optional(Type.Union([Type.Literal('standard'), Type.Literal('relaxed'), Type.Null()])),
  isOpen: Type.Boolean(),
  progress: Type.Union([Type.Literal('unseen'), Type.Literal('learning'), Type.Literal('learned')]),
  targetCount: Type.Integer({ minimum: 0 }),
  learnedTargetCount: Type.Integer({ minimum: 0 }),
  /** Targets of the node whose current revision has no current support although they were learned or practiced on an earlier one: «da riconfermare». */
  reconfirmTargetIds: Type.Array(Type.String()),
  prerequisites: Type.Array(PrerequisiteReadinessSchema),
}, { additionalProperties: false });
const AccessGrantSchema = Type.Object({
  conceptId: Type.String(), mode: Type.Union([Type.Literal('standard'), Type.Literal('relaxed')]),
  requestId: UuidV7, grantedAt: IsoDateTime,
  reasons: Type.Array(Type.Object({
    prerequisiteId: Type.String(),
    reason: Type.Union([Type.Literal('first_pass'), Type.Literal('pretest'), Type.Literal('learner_request')]),
    targetCount: Type.Integer({ minimum: 0 }), attemptedTargetCount: Type.Integer({ minimum: 0 }),
    learnedTargetCount: Type.Integer({ minimum: 0 }), requiredLearnedTargetCount: Type.Integer({ minimum: 0 }),
  }, { additionalProperties: false })),
}, { additionalProperties: false });

export const ProjectSessionFocusSchema = Type.Object(
  {
    projectId: Uuid,
    activationVersion: Type.Integer({ minimum: 0 }),
    activeSessionId: Type.Union([Uuid, Type.Null()]),
    sessions: Type.Array(LearningSessionSchema),
    availability: Type.Array(NodeAvailabilitySchema),
    access: Type.Array(AccessGrantSchema),
  },
  { additionalProperties: false },
);

export const ActivateSessionRequestSchema = Type.Object(
  {
    commandId: UuidV7,
    expectedActivationVersion: Type.Integer({ minimum: 0 }),
    nodeId: Type.String({ minLength: 1, maxLength: 128, pattern: '\\S' }),
    /** Resume this suspended chat, on its current node. */
    sessionId: Type.Optional(Uuid),
    /** ONECHAT «Nuova chat»: the active session is suspended and a new chat starts on the node, instead of the active chat moving there. */
    newChat: Type.Optional(Type.Literal(true)),
    access: Type.Optional(Type.Union([Type.Literal('recommendation'), Type.Literal('learner_request')])),
    /** «Rispondo “Non lo so” e cambio nodo»: the open exercise of the session being left, answered with that explicit choice only. */
    dontKnowExerciseId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

export const NextNodeRequestSchema = Type.Object({
  commandId: UuidV7,
  expectedActivationVersion: Type.Integer({ minimum: 0 }),
  /** Confirms the learner may answer this exercise «Non lo so» when a destination is selected. */
  dontKnowExerciseId: Type.Optional(Uuid),
}, { additionalProperties: false });

const RecommendedNodeSchema = Type.Object({
  conceptId: Type.String(),
  access: Type.Literal('recommendation'),
}, { additionalProperties: false });

export const NextReasonSchema = Type.Union([Type.Literal('objective_met'), Type.Literal('stuck'), Type.Literal('learner_request')]);
export const NextStepSchema = Type.Object({
  reason: NextReasonSchema,
  proposal: Type.Union([
    Type.Object({ kind: Type.Literal('choose_node'), nodes: Type.Array(RecommendedNodeSchema) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('review') }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('recommended_nodes'), nodes: Type.Array(RecommendedNodeSchema, { minItems: 1 }) }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('optional_recap') }, { additionalProperties: false }),
  ]),
}, { additionalProperties: false });
export type NextStep = Static<typeof NextStepSchema>;
export type NextNodeRequest = Static<typeof NextNodeRequestSchema>;

export type LearningSessionStatus = Static<typeof LearningSessionStatusSchema>;
export type LearningSession = Static<typeof LearningSessionSchema>;
export type ProjectSessionFocus = Static<typeof ProjectSessionFocusSchema>;
export type ActivateSessionRequest = Static<typeof ActivateSessionRequestSchema>;

/**
 * «Termina sessione» (T19): ends the active session on purpose. With an exercise without an answer it is refused, unless the learner
 * chose «Rispondo “Non lo so” e termino» on that very exercise (`dontKnowExerciseId`). Closing a tab or the app never sends it.
 */
export const EndSessionRequestSchema = Type.Object({
  commandId: UuidV7,
  sessionId: Uuid,
  expectedActivationVersion: Type.Integer({ minimum: 0 }),
  dontKnowExerciseId: Type.Optional(Uuid),
}, { additionalProperties: false });

/**
 * The closure card of an ended session, in words and without scores: the targets the session addressed (learned, or with an evaluation
 * still running in the background), the Tutor's questions left open and the next planned review of the project.
 */
export const SessionClosureSchema = Type.Object({
  sessionId: Uuid,
  nodeId: Type.String({ minLength: 1, maxLength: 128, pattern: '\\S' }),
  /** The project's activation version the closure produced: no session is active at it. */
  activationVersion: Type.Integer({ minimum: 1 }),
  endedAt: IsoDateTime,
  targets: Type.Array(Type.Object({
    targetId: Type.String({ minLength: 1 }),
    statement: Type.String({ minLength: 1 }),
    /** Learned in this session: learned now on the evidence of one of its exercises. A target learned earlier is only addressed here. */
    learned: Type.Boolean(),
    evaluationPending: Type.Boolean(),
  }, { additionalProperties: false })),
  openQuestions: Type.Array(Type.Object({ entryId: Uuid, text: Type.String() }, { additionalProperties: false })),
  /** `today`: the project has a review in today's plan; `scheduled`: the earliest planned date of a project review; null: none planned. */
  nextReview: Type.Union([
    Type.Object({ kind: Type.Literal('today') }, { additionalProperties: false }),
    Type.Object({ kind: Type.Literal('scheduled'), dueAt: IsoDateTime }, { additionalProperties: false }),
    Type.Null(),
  ]),
}, { additionalProperties: false });
export type EndSessionRequest = Static<typeof EndSessionRequestSchema>;
export type SessionClosure = Static<typeof SessionClosureSchema>;

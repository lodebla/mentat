import { Type, type Static } from '@sinclair/typebox';
import { ExerciseAnswerSchema, LearnerExerciseItemSchema } from './exercise-assessment';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const UuidV7 = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  minLength: 36,
  maxLength: 36,
});

export const PracticeAnchorSchema = Type.Object({
  sessionId: Uuid,
  turnId: Uuid,
  expectedActivationVersion: Type.Integer({ minimum: 1 }),
  targetRevision: Type.String({ minLength: 1 }),
}, { additionalProperties: false });
export type PracticeAnchor = Static<typeof PracticeAnchorSchema>;

const PracticeTarget = Type.Object({
  targetId: Type.String({ minLength: 1, pattern: '\\S' }),
  statement: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

/**
 * A closed level-1 question, either requested for a goal or offered during a Tutor turn. No
 * evidence, attempt, mastery, coverage, rating, memory, review plan, session progress, paid model or Tutor turn ever reads it.
 * `practiceId` names the question a tab is showing: a command about another one is stale.
 */
export const WaitingPracticeRequestSchema = Type.Union([
  Type.Object({ commandId: UuidV7, action: Type.Literal('practice'), targetId: PracticeTarget.properties.targetId, ...PracticeAnchorSchema.properties }, { additionalProperties: false }),
  Type.Object({ commandId: UuidV7, sessionId: Uuid, turnId: Uuid, action: Type.Literal('open') }, { additionalProperties: false }),
  Type.Object({ commandId: UuidV7, sessionId: Uuid, turnId: Uuid, action: Type.Literal('skip'), practiceId: Uuid }, { additionalProperties: false }),
  Type.Object({ commandId: UuidV7, sessionId: Uuid, turnId: Uuid, action: Type.Literal('answer'), practiceId: Uuid, answer: ExerciseAnswerSchema }, { additionalProperties: false }),
]);
export type WaitingPracticeRequest = Static<typeof WaitingPracticeRequestSchema>;

const PracticeOutcomeSchema = Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail')]);

/**
 * The session's current question. `idle.available`: a new question can be opened now. A question keeps no solution; `checked` carries
 * the short feedback of the answer just given, only to the turn it was asked in.
 */
export const WaitingPracticeSchema = Type.Union([
  Type.Object({ state: Type.Literal('idle'), available: Type.Boolean() }, { additionalProperties: false }),
  Type.Object({
    state: Type.Literal('question'), practiceId: Uuid, turnId: Uuid, item: LearnerExerciseItemSchema, practiceTarget: Type.Optional(PracticeTarget),
  }, { additionalProperties: false }),
  Type.Object({
    state: Type.Literal('checked'), practiceId: Uuid, turnId: Uuid, item: LearnerExerciseItemSchema,
    practiceTarget: Type.Optional(PracticeTarget),
    outcome: PracticeOutcomeSchema, explanation: Type.String({ minLength: 1 }), available: Type.Boolean(),
  }, { additionalProperties: false }),
]);
export type WaitingPractice = Static<typeof WaitingPracticeSchema>;

import { Type, type Static } from '@sinclair/typebox';

const strict = { additionalProperties: false } as const;
const uuid = Type.String({ format: 'uuid' });
const count = Type.Integer({ minimum: 0 });
const text = Type.String({ minLength: 1 });
const percent = Type.Number({ minimum: 0, maximum: 100 });
const rate = Type.Union([percent, Type.Null()]);
const Technique = Type.Union([
  Type.Literal('retrieval'), Type.Literal('spacing'), Type.Literal('self_explanation'), Type.Literal('contrast'), Type.Literal('prediction'),
  Type.Literal('example'), Type.Literal('analogy'), Type.Literal('diagram'), Type.Literal('application'), Type.Literal('interleaving'),
]);
export const StudyActivitySchema = Type.Object({ afterTurnId: uuid, conceptId: text, technique: Technique }, strict);
export type StudyActivity = Static<typeof StudyActivitySchema>;
export const HINT_REQUEST_MESSAGE = 'Dammi un aiuto per questa domanda, un passo alla volta.';
const Preferences = Type.Object({
  minutes: Type.Union([Type.Literal(5), Type.Literal(15), Type.Literal(30)]),
  technique: Type.Union([Technique, Type.Null()]), waitingEnabled: Type.Boolean(), experiment: Type.Boolean(),
}, strict);
const CheckIn = Type.Object({
  predictedDifficulty: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3), Type.Null()]),
  reflection: Type.Union([Type.Literal('clear'), Type.Literal('uncertain'), Type.Literal('stuck'), Type.Null()]),
  confusedWith: Type.Union([text, Type.Null()]),
}, strict);
export const StudyChangeSchema = Type.Union([
  Type.Object({ type: Type.Literal('preferences'), expectedVersion: count, preferences: Preferences }, strict),
  Type.Object({ type: Type.Literal('check_in'), expectedVersion: count, sessionId: uuid, conceptId: text,
    activationVersion: count, checkIn: CheckIn }, strict),
]);
const Active = Type.Object({
  sessionId: uuid, conceptId: text, activationVersion: count, version: count, checkIn: CheckIn,
  related: Type.Array(Type.Object({ id: text, title: text }, strict)),
  guidance: Type.Object({
    bottleneck: Type.Union([Type.Literal('retrieval'), Type.Literal('connection'), Type.Literal('regulation'), Type.Literal('struggle'),
      Type.Literal('return'), Type.Literal('calibration'), Type.Literal('unmeasured')]),
    certainty: Type.Union([Type.Literal('none'), Type.Literal('low'), Type.Literal('medium'), Type.Literal('high')]),
    reasons: Type.Array(text), technique: Technique, learnerSuggestion: text,
    techniqueSource: Type.Union([Type.Literal('activity'), Type.Literal('preference'), Type.Literal('experiment'), Type.Literal('recommendation')]),
    recommendation: Type.Object({ technique: Technique, reason: text }, strict),
    support: Type.Union([Type.Literal('worked'), Type.Literal('partial'), Type.Literal('guided'), Type.Literal('independent')]),
    hintLevel: Type.Integer({ minimum: 0, maximum: 5 }), intakeRemaining: count,
    calibration: Type.Object({ count, expected: rate, observed: rate, signedGap: Type.Union([Type.Number(), Type.Null()]) }, strict),
    transfer: Type.Object({ count, successes: count, partials: count, rate }, strict),
    outcomes: Type.Array(Type.Object({ technique: Technique, count, successes: count, delayedCount: count, delayedSuccesses: count }, strict)),
  }, strict),
}, strict);
const MemoryFit = Type.Object({ mode: text, status: Type.Union([Type.Literal('insufficient'), Type.Literal('baseline'), Type.Literal('improved')]),
  training: count, validation: count, targets: count, mixedTargets: count, late: count,
  baselineLoss: Type.Union([Type.Number(), Type.Null()]), candidateLoss: Type.Union([Type.Number(), Type.Null()]),
}, strict);
const TrialArm = Type.Object({ technique: Technique, assigned: count, count: count, successes: count }, strict);
const Experiment = Type.Object({ status: Type.Union([Type.Literal('off'), Type.Literal('collecting'), Type.Literal('running'), Type.Literal('paused')]),
  sample: count, minimum: count, windows: Type.Array(Type.Object({ days: count, arms: Type.Array(TrialArm), matched: count,
    difference: Type.Union([Type.Number(), Type.Null()]) }, strict)),
}, strict);
const connectionSource = {
  exerciseId: uuid, answeredAt: Type.String({ format: 'date-time' }),
  sourceTargetId: text, sourceStatement: text, sourceOutcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail')]),
  targetId: text, targetStatement: text,
};
const Connection = Type.Union([
  Type.Object({ ...connectionSource, criterion: text, level: Type.Union([Type.Literal(2), Type.Literal(3)]),
    outcome: Type.Union([Type.Literal('pass'), Type.Literal('fail')]), extensionHours: Type.Literal(0) }, strict),
  Type.Object({ ...connectionSource, criterion: Type.Null(), level: Type.Null(), outcome: Type.Null(), extensionHours: Type.Number({ minimum: 0 }) }, strict),
]);
export const StudyCoachSchema = Type.Object({
  version: count, preferences: Preferences, active: Type.Union([Active, Type.Null()]), experiment: Experiment,
  strategies: Type.Array(Type.Object({ id: Technique, label: text, strength: Type.Union([Type.Literal('strong'), Type.Literal('conditional')]),
    condition: text, source: text }, strict)),
  memory: Type.Array(MemoryFit), links: Type.Array(Connection),
  deferrals: Type.Array(Type.Object({
    exerciseId: uuid, answeredAt: Type.String({ format: 'date-time' }), sourceTargetId: text, sourceStatement: Type.Union([text, Type.Null()]),
    targetId: text, targetStatement: text, originalDueAt: Type.String({ format: 'date-time' }), dueAt: Type.String({ format: 'date-time' }),
  }, strict)),
}, strict);
export type StudyCoachView = Static<typeof StudyCoachSchema>;
export type StudyChange = Static<typeof StudyChangeSchema>;

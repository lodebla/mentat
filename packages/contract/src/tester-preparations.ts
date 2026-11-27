import { Type, type Static } from '@sinclair/typebox';

const Nullable = <T extends ReturnType<typeof Type.String>>(schema: T) => Type.Union([schema, Type.Null()]);

/** The result of the checks of the code on one version of the item: never the item itself. */
export const PreparationCheckSchema = Type.Object(
  {
    valid: Type.Boolean(),
    /** The validation messages of the code (paths and rules), never values of the item. */
    errors: Type.Array(Type.String()),
    /** Initial check: the draft matches the request (target, revision, level, band). Final check: the final version matches the draft. */
    matches: Type.Union([Type.Boolean(), Type.Null()]),
    artifactFailures: Type.Integer({ minimum: 0 }),
  },
  { additionalProperties: false },
);

/** One invocation of the generator or of the solver, with the versions of model and prompts and its cost with provenance. */
export const PreparationInvocationSchema = Type.Object(
  {
    providerAttemptId: Type.String(),
    attemptNumber: Type.Integer({ minimum: 1 }),
    role: Type.String({ minLength: 1 }),
    provider: Nullable(Type.String()),
    model: Nullable(Type.String()),
    modelConfigId: Type.String({ minLength: 1 }),
    promptVersion: Nullable(Type.String()),
    piAiVersion: Nullable(Type.String()),
    status: Type.Union([Type.Literal('sending'), Type.Literal('rejected'), Type.Literal('configuration_error'), Type.Literal('failed'), Type.Literal('uncertain'), Type.Literal('received')]),
    /** The technical error, as a code: the cause and the unavailability of the provider. */
    cause: Nullable(Type.String()),
    unavailability: Nullable(Type.String()),
    /** Whether the code accepted the output (a draft, a feedback, a decision) or refused it. */
    validation: Type.Union([Type.Literal('pending'), Type.Literal('accepted'), Type.Literal('refused'), Type.Null()]),
    startedAt: Type.String(),
    durationMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    cost: Type.Object(
      {
        /** `null` is «non noto» or «non disponibile», never zero. */
        usd: Type.Union([Type.Number(), Type.Null()]),
        provenance: Type.Union([
          Type.Literal('provider_reported'), Type.Literal('catalog_estimate'), Type.Literal('subscription_equivalent'), Type.Literal('not_executed'),
          Type.Literal('unavailable'), Type.Literal('unknown'),
        ]),
      },
      { additionalProperties: false },
    ),
    simulated: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);

/**
 * E21: the trace of one preparation of an exercise (spec Esercizi, «Traccia di preparazione»; story 71), as the owner reads it in the tester view.
 * Until an administration of the item has been evaluated (the learner's answer has an evidence: a failed evaluation is not enough), the trace is
 * structure only (`content: 'hidden_until_answer'`): steps, checks,
 * versions, costs and the reason as a code, never the draft, the solver's input and feedback, the generator's rationale or the final version,
 * which carry the solution and the criteria. A preparation that admitted no item is never answered, so its texts stay hidden.
 */
export const PreparationTraceSchema = Type.Object(
  {
    workId: Type.String(),
    targetId: Type.String({ minLength: 1 }),
    targetRevision: Type.String({ minLength: 1 }),
    level: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3)]),
    priority: Type.Union([Type.Literal('interactive'), Type.Literal('background')]),
    requestedBand: Type.Union([Type.Literal('easy'), Type.Literal('intermediate'), Type.Literal('hard'), Type.Null()]),
    status: Type.Union([Type.Literal('pending'), Type.Literal('admitted'), Type.Literal('hold'), Type.Literal('failed')]),
    itemId: Nullable(Type.String()),
    replacesItemId: Type.Optional(Type.String()),
    retryOfWorkId: Type.Optional(Type.String()),
    policyVersion: Type.String({ minLength: 1 }),
    requestedAt: Type.String(),
    completedAt: Nullable(Type.String()),
    /** The reason the preparation did not admit an item, as the project snapshot shows it; `generator_hold` for a held one (its rationale is a hidden text). */
    failure: Nullable(Type.String()),
    content: Type.Union([Type.Literal('available'), Type.Literal('hidden_until_answer')]),
    checks: Type.Object({ initial: Type.Union([PreparationCheckSchema, Type.Null()]), final: Type.Union([PreparationCheckSchema, Type.Null()]) }, { additionalProperties: false }),
    /** The generator's decision after the solver: `rationale` only once the content is available. */
    decision: Type.Union([
      Type.Object({ decision: Type.String({ minLength: 1 }), unresolvedSubstantialIssue: Type.Boolean(), rationale: Type.Optional(Type.String()) }, { additionalProperties: false }),
      Type.Null(),
    ]),
    invocations: Type.Array(PreparationInvocationSchema),
    cost: Type.Object(
      {
        /** Known amounts (reported and catalogue estimates) of the invocations; `null` when none is known. */
        knownUsd: Type.Union([Type.Number(), Type.Null()]),
        calls: Type.Integer({ minimum: 0 }),
        callsWithoutKnownCost: Type.Integer({ minimum: 0 }),
      },
      { additionalProperties: false },
    ),
    /** Only with `content: 'available'`. */
    draft: Type.Optional(Type.Unknown()),
    solverInput: Type.Optional(Type.Unknown()),
    solverFeedback: Type.Optional(Type.Unknown()),
    finalItem: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: false },
);

export const TesterPreparationsViewSchema = Type.Object(
  { preparations: Type.Array(PreparationTraceSchema) },
  { additionalProperties: false },
);

export type PreparationCheck = Static<typeof PreparationCheckSchema>;
export type PreparationInvocation = Static<typeof PreparationInvocationSchema>;
export type PreparationTrace = Static<typeof PreparationTraceSchema>;
export type TesterPreparationsView = Static<typeof TesterPreparationsViewSchema>;

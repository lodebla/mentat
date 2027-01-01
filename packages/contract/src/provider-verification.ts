import { Type, type Static } from '@sinclair/typebox';

const Uuid = Type.String({ pattern: '^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$', minLength: 36, maxLength: 36 });
const ModelConfigId = Type.String({ pattern: '^[a-f0-9]{64}$', minLength: 64, maxLength: 64 });
const IsoDateTime = Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?(?:Z|[+-]\\d{2}:\\d{2})$' });

export const ProviderRoleSchema = Type.Union([
  Type.Literal('tutor'),
  Type.Literal('reviewer'),
  Type.Literal('solver'),
  Type.Literal('exercise_generator'),
  Type.Literal('roadmap_generator'),
  Type.Literal('artifact_generator'),
  Type.Literal('continuity_summary'),
]);

export const ProviderApiSchema = Type.Union([
  Type.Literal('openai-responses'),
  Type.Literal('openai-completions'),
  Type.Literal('anthropic-messages'),
]);

// TypeBox checks strings with a JS pattern. Accept surrogate pairs, never half a code point,
// control characters, invisible separators or direction overrides inside a model id.
export const ProviderModelIdSchema = Type.String({
  minLength: 1, maxLength: 160,
  pattern: '^(?:[^\\s\\x00-\\x1f\\x7f-\\x9f\\u200b\\u202a-\\u202e\\u2066-\\u2069\\ud800-\\udfff]|[\\ud800-\\udbff][\\udc00-\\udfff])+$',
});
const ModelConfigurationCommonProperties = {
  role: ProviderRoleSchema,
  model: ProviderModelIdSchema,
  parameters: Type.Object({
    imageInput: Type.Optional(Type.Boolean()),
    reasoningEffort: Type.Optional(Type.Union([
      Type.Literal('minimal'),
      Type.Literal('low'),
      Type.Literal('medium'),
      Type.Literal('high'),
      Type.Literal('xhigh'),
    ])),
  }, { additionalProperties: false }),
};

const OpenAIKeyConfigurationSchema = Type.Object({
  ...ModelConfigurationCommonProperties,
  provider: Type.Literal('openai'),
  api: Type.Union([Type.Literal('openai-responses'), Type.Literal('openai-completions')]),
  accessMode: Type.Literal('api_key'),
  endpointCredentialId: Type.Null(),
  apiKeyCredentialId: Uuid,
}, { additionalProperties: false });

const OpenAICompatibleKeyConfigurationSchema = Type.Object({
  ...ModelConfigurationCommonProperties,
  provider: Type.Literal('openai-compatible'),
  api: Type.Union([Type.Literal('openai-responses'), Type.Literal('openai-completions')]),
  accessMode: Type.Literal('api_key'),
  endpointCredentialId: Uuid,
  apiKeyCredentialId: Uuid,
}, { additionalProperties: false });

const OpenAICompatibleLocalConfigurationSchema = Type.Object({
  ...ModelConfigurationCommonProperties,
  provider: Type.Literal('openai-compatible'),
  api: Type.Union([Type.Literal('openai-responses'), Type.Literal('openai-completions')]),
  accessMode: Type.Literal('local'),
  endpointCredentialId: Uuid,
  apiKeyCredentialId: Type.Null(),
}, { additionalProperties: false });

const ChatGPTSubscriptionConfigurationSchema = Type.Object({
  ...ModelConfigurationCommonProperties,
  provider: Type.Literal('openai'),
  api: Type.Literal('openai-responses'),
  accessMode: Type.Literal('subscription'),
  endpointCredentialId: Type.Null(),
  apiKeyCredentialId: Type.Null(),
}, { additionalProperties: false });

const AnthropicKeyConfigurationSchema = Type.Object({
  ...ModelConfigurationCommonProperties,
  provider: Type.Literal('anthropic'),
  api: Type.Literal('anthropic-messages'),
  accessMode: Type.Literal('api_key'),
  endpointCredentialId: Type.Null(),
  apiKeyCredentialId: Uuid,
}, { additionalProperties: false });

export const ModelConfigurationRequestSchema = Type.Union([
  OpenAIKeyConfigurationSchema,
  OpenAICompatibleKeyConfigurationSchema,
  OpenAICompatibleLocalConfigurationSchema,
  ChatGPTSubscriptionConfigurationSchema,
  AnthropicKeyConfigurationSchema,
]);
 

export const ModelConfigurationReceiptSchema = Type.Object(
  {
    modelConfigId: ModelConfigId,
    role: ProviderRoleSchema,
    status: Type.Literal('experimental'),
    createdAt: IsoDateTime,
  },
  { additionalProperties: false },
);
export const ModelConfigurationSnapshotSchema = Type.Object(
  {
    role: ProviderRoleSchema,
    modelConfigId: ModelConfigId,
    provider: Type.Union([Type.Literal('openai'), Type.Literal('openai-compatible'), Type.Literal('anthropic')]),
    api: ProviderApiSchema,
    accessMode: Type.Union([Type.Literal('api_key'), Type.Literal('local'), Type.Literal('subscription')]),
    model: Type.String({ minLength: 1, maxLength: 160 }),
    parameters: Type.Object({
      imageInput: Type.Optional(Type.Boolean()),
      reasoningEffort: Type.Optional(Type.Union([
        Type.Literal('minimal'),
        Type.Literal('low'),
        Type.Literal('medium'),
        Type.Literal('high'),
        Type.Literal('xhigh'),
      ])),
    }, { additionalProperties: false }),
    verificationStatus: Type.Union([
      Type.Literal('experimental'),
      Type.Literal('verified'),
      Type.Literal('limited'),
      Type.Literal('unsuitable'),
    ]),
    /** True while the active configuration has never been classified: a new model, prompt or endpoint flags only its own role. */
    reverificationRequired: Type.Boolean(),
    /** Shown with an experimental or limited role; null for a suitable one. */
    warning: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    /** Why an unsuitable role is blocked; null otherwise. */
    blockedReason: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    failedScenarios: Type.Array(Type.String({ minLength: 1 })),
    createdAt: IsoDateTime,
  },
  { additionalProperties: false },
);

export const ModelConfigurationListSchema = Type.Array(ModelConfigurationSnapshotSchema);

/** The models a provider lists for an access mode (pi-ai catalogs), offered by the admin model picker; prices in USD per 1M tokens. */
export const ModelCatalogSchema = Type.Array(Type.Object({
  provider: Type.Union([Type.Literal('openai'), Type.Literal('anthropic')]),
  accessMode: Type.Union([Type.Literal('api_key'), Type.Literal('subscription')]),
  models: Type.Array(Type.Object({
    id: Type.String({ minLength: 1, maxLength: 160 }),
    name: Type.String({ minLength: 1 }),
    reasoning: Type.Boolean(),
    contextWindow: Type.Integer({ minimum: 0 }),
    inputPerMTok: Type.Optional(Type.Number({ minimum: 0 })),
    outputPerMTok: Type.Optional(Type.Number({ minimum: 0 })),
  }, { additionalProperties: false })),
}, { additionalProperties: false }));

export const ModelVerificationRequestSchema = Type.Object(
  {
    role: ProviderRoleSchema,
    approved: Type.Literal(true),
    modelConfigId: Type.Optional(ModelConfigId),
    projectId: Type.Optional(Uuid),
  },
  { additionalProperties: false },
);

export const ModelVerificationReceiptSchema = Type.Object(
  {
    status: Type.Literal('accepted'),
    verificationId: Uuid,
    workId: Uuid,
    role: ProviderRoleSchema,
    modelConfigId: ModelConfigId,
    projectId: Type.Optional(Uuid),
    acceptedAt: IsoDateTime,
    /** What the approved work may consume: scenarios × runs, and the ceiling of provider invocations including repeated unevaluable runs. */
    declaredConsumption: Type.Object({
      scenarios: Type.Integer({ minimum: 1 }),
      runsPerScenario: Type.Integer({ minimum: 1 }),
      maxInvocations: Type.Integer({ minimum: 1 }),
      /** Reviewer only: the cases of the reference set the verification uses, one graded answer each (I15). */
      referenceCases: Type.Optional(Type.Integer({ minimum: 0 })),
    }, { additionalProperties: false }),
  },
  { additionalProperties: false },
);

const ProviderAttemptClassSchema = Type.Union([
  Type.Literal('rejected'),
  Type.Literal('configuration_error'),
  Type.Literal('failed'),
  Type.Literal('uncertain'),
  Type.Literal('received'),
]);

const ProviderUnavailabilitySchema = Type.Union([
  Type.Literal('provider_busy'),
  Type.Literal('quota_exhausted'),
  Type.Literal('reconnect_required'),
  Type.Literal('key_missing'),
  Type.Literal('key_unreadable'),
  Type.Literal('key_wrong'),
  Type.Literal('key_check_missing'),
  Type.Literal('secret_corrupt'),
  Type.Literal('misconfigured'),
]);

const ProviderUsageSchema = Type.Object({
  input: Type.Optional(Type.Integer({ minimum: 0 })),
  output: Type.Optional(Type.Integer({ minimum: 0 })),
  cacheRead: Type.Optional(Type.Integer({ minimum: 0 })),
  cacheWrite: Type.Optional(Type.Integer({ minimum: 0 })),
  reasoning: Type.Optional(Type.Integer({ minimum: 0 })),
}, { additionalProperties: false });

const InvocationCostSchema = Type.Object({
  usd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  provenance: Type.Union([
    Type.Literal('provider_reported'),
    Type.Literal('catalog_estimate'),
    Type.Literal('subscription_equivalent'),
    Type.Literal('not_executed'),
    Type.Literal('unavailable'),
    Type.Literal('unknown'),
  ]),
}, { additionalProperties: false });

export const ProviderAttemptSnapshotSchema = Type.Object({
  providerAttemptId: Uuid,
  workId: Uuid,
  cycleId: Uuid,
  modelConfigId: ModelConfigId,
  attemptNumber: Type.Integer({ minimum: 1 }),
  status: Type.Union([
    Type.Literal('sending'),
    Type.Literal('rejected'),
    Type.Literal('configuration_error'),
    Type.Literal('failed'),
    Type.Literal('uncertain'),
    Type.Literal('received'),
  ]),
  class: Type.Union([ProviderAttemptClassSchema, Type.Null()]),
  validation: Type.Union([Type.Literal('pending'), Type.Literal('accepted'), Type.Literal('refused'), Type.Null()]),
  unavailability: Type.Union([ProviderUnavailabilitySchema, Type.Null()]),
  startedAt: IsoDateTime,
  completedAt: Type.Union([IsoDateTime, Type.Null()]),
  durationMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  firstTokenMs: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  usage: Type.Union([ProviderUsageSchema, Type.Null()]),
  catalogEstimateUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  providerReportedUsd: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
  cost: InvocationCostSchema,
}, { additionalProperties: false });

const CheckResultSchema = Type.Union([Type.Literal('passed'), Type.Literal('failed'), Type.Literal('not_applicable')]);
const ModelVerificationOutcomeSchema = Type.Object({
  result: Type.Union([Type.Literal('passed'), Type.Literal('unsuitable')]),
  streaming: Type.Union([Type.Literal('passed'), Type.Literal('failed')]),
  strictTools: CheckResultSchema,
  parallelToolCallsDisabled: CheckResultSchema,
  sdkRetriesDisabled: Type.Union([Type.Literal('passed'), Type.Literal('failed')]),
  textUtf8: Type.Union([Type.Literal('passed'), Type.Literal('failed')]),
}, { additionalProperties: false });

/** Results of one scenario of a role suite: three evaluable runs, plus the refused or failed provider runs that were repeated. */
export const ModelVerificationScenarioSchema = Type.Object({
  scenarioId: Type.String({ minLength: 1 }),
  /** At least one run missed an eliminatory requirement (strict tools, mandatory call, streaming, UTF-8, ChatGPT request checks). */
  eliminatory: Type.Boolean(),
  passedRuns: Type.Integer({ minimum: 0 }),
  failedRuns: Type.Integer({ minimum: 0 }),
  unevaluableRuns: Type.Integer({ minimum: 0 }),
}, { additionalProperties: false });

export const ModelVerificationSnapshotSchema = Type.Object({
  verificationId: Uuid,
  workId: Uuid,
  cycleId: Uuid,
  role: ProviderRoleSchema,
  modelConfigId: ModelConfigId,
  projectId: Type.Union([Uuid, Type.Null()]),
  afterSeq: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
  status: Type.Union([
    Type.Literal('queued'),
    Type.Literal('running'),
    Type.Literal('passed'),
    Type.Literal('limited'),
    Type.Literal('unsuitable'),
    Type.Literal('failed'),
    Type.Literal('rejected'),
    Type.Literal('configuration_error'),
    Type.Literal('uncertain'),
    Type.Literal('quota_exhausted'),
  ]),
  approvedAt: IsoDateTime,
  acceptedAt: IsoDateTime,
  startedAt: Type.Union([IsoDateTime, Type.Null()]),
  completedAt: Type.Union([IsoDateTime, Type.Null()]),
  attempts: Type.Array(ProviderAttemptSnapshotSchema),
  outcome: Type.Union([ModelVerificationOutcomeSchema, Type.Null()]),
  /** Role classification once the verification concluded; null while running or when it could not conclude. */
  classification: Type.Union([Type.Literal('suitable'), Type.Literal('limited'), Type.Literal('unsuitable'), Type.Null()]),
  blockedReason: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  failedScenarios: Type.Array(Type.String({ minLength: 1 })),
  /** The author's initial checks of the role; the reference set is a separate calibration (I15). */
  scenarios: Type.Array(ModelVerificationScenarioSchema),
  /** Reviewer only: the published reference set the verification used, by identity and version; null without one. */
  referenceSet: Type.Union([Type.Object({ setId: Uuid, version: Type.Integer({ minimum: 1 }) }, { additionalProperties: false }), Type.Null()]),
  /** The Reviewer's grades of the reference cases against the human outcome; technical failures are counted apart from disagreements. */
  referenceResults: Type.Union([Type.Object({
    caseCount: Type.Integer({ minimum: 0 }),
    evaluatedCases: Type.Integer({ minimum: 0 }),
    matchingOutcomes: Type.Integer({ minimum: 0 }),
    invalidVerdicts: Type.Integer({ minimum: 0 }),
    unevaluableCases: Type.Integer({ minimum: 0 }),
    /** Cases the set still held but that could no longer be sent: excluded or no longer authorized when the verification ran. */
    unavailableCases: Type.Integer({ minimum: 0 }),
    /** Cases the concluded verification never ran (it stopped before them, or the model was already unsuitable). */
    notRunCases: Type.Integer({ minimum: 0 }),
    /** Cases erased with their material after the verification was accepted and before their run. */
    erasedCases: Type.Integer({ minimum: 0 }),
    cases: Type.Array(Type.Object({
      caseId: Uuid,
      category: Type.String({ minLength: 1 }),
      humanOutcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail')]),
      reviewerOutcome: Type.Union([Type.Literal('pass'), Type.Literal('partial'), Type.Literal('fail'), Type.Null()]),
      status: Type.Union([Type.Literal('evaluated'), Type.Literal('invalid_verdict'), Type.Literal('unevaluable'), Type.Literal('unavailable'), Type.Literal('not_run'), Type.Literal('pending')]),
      /** Why an unavailable case was not sent: an exclusion of §9 or `no_authorization`. */
      reason: Type.Optional(Type.String({ minLength: 1 })),
    }, { additionalProperties: false })),
  }, { additionalProperties: false }), Type.Null()]),
  interruptedResponse: Type.Union([
    Type.Object({
      workId: Uuid,
      text: Type.String(),
      savedAt: IsoDateTime,
    }, { additionalProperties: false }),
    Type.Null(),
  ]),
}, { additionalProperties: false });

export type ProviderRole = Static<typeof ProviderRoleSchema>;
export type ProviderApi = Static<typeof ProviderApiSchema>;
export type ModelConfigurationRequest = Static<typeof ModelConfigurationRequestSchema>;
export type ModelConfigurationReceipt = Static<typeof ModelConfigurationReceiptSchema>;
export type ModelVerificationRequest = Static<typeof ModelVerificationRequestSchema>;
export type ModelConfigurationSnapshot = Static<typeof ModelConfigurationSnapshotSchema>;
export type ModelConfigurationList = Static<typeof ModelConfigurationListSchema>;
export type ModelCatalog = Static<typeof ModelCatalogSchema>;
export type ModelVerificationReceipt = Static<typeof ModelVerificationReceiptSchema>;
export type ProviderAttemptSnapshot = Static<typeof ProviderAttemptSnapshotSchema>;
export type ModelVerificationSnapshot = Static<typeof ModelVerificationSnapshotSchema>;

/**
 * The Italian name of each model role, the only one a person reads (web pages, `mentat status`, messages to the administrator): never show
 * a role id like `roadmap_generator`. Typed on every role, so a new role without a name is a type error. Display only: role ids, stored
 * values, prompts and their hashes keep their own words.
 */
export const PROVIDER_ROLE_NAMES: Readonly<Record<ProviderRole, string>> = {
  tutor: 'Tutor',
  reviewer: 'Reviewer',
  solver: 'Risolutore',
  exercise_generator: 'Generatore di esercizi',
  roadmap_generator: 'Generatore di roadmap',
  artifact_generator: 'Generatore di artefatti',
  continuity_summary: 'Riassunto di continuità',
};

/** A role's name from a value typed as a plain string; an unknown id (a newer server) is shown as it is rather than hidden. */
export function providerRoleName(role: string): string {
  return Object.hasOwn(PROVIDER_ROLE_NAMES, role) ? PROVIDER_ROLE_NAMES[role as ProviderRole] : role;
}

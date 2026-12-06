import { Type, type Static } from '@sinclair/typebox';
import { ProviderRoleSchema } from './provider-verification';

const Count = Type.Integer({ minimum: 0 });
const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

/** How the cost of one call is known (I09): an amount, an estimate, an equivalent consumption, a request never executed, or no known cost. */
export const CostProvenanceSchema = Type.Union([
  Type.Literal('provider_reported'),
  Type.Literal('catalog_estimate'),
  Type.Literal('subscription_equivalent'),
  Type.Literal('not_executed'),
  Type.Literal('unavailable'),
  Type.Literal('unknown'),
]);

export const CostAccessModeSchema = Type.Union([Type.Literal('api_key'), Type.Literal('local'), Type.Literal('subscription')]);

/** Token counts as the provider returned them; a field the provider did not return is absent. */
export const CallTokensSchema = Type.Object({
  input: Type.Optional(Type.Number()),
  output: Type.Optional(Type.Number()),
  cacheRead: Type.Optional(Type.Number()),
  cacheWrite: Type.Optional(Type.Number()),
}, { additionalProperties: false });

/** One call as the reading shows it: `usd` is `null` for «non noto» or «non disponibile», never zero; zero is only `not_executed`. */
export const CallCostSchema = Type.Object({
  callId: Type.String(),
  role: ProviderRoleSchema,
  model: Type.Union([Type.String(), Type.Null()]),
  piAiVersion: Type.Union([Type.String(), Type.Null()]),
  accessMode: Type.Union([CostAccessModeSchema, Type.Null()]),
  /** `rejected`, `configuration_error`, `failed`, `uncertain`, `received`, or `sending` for a call whose outcome was never settled. */
  status: Type.String(),
  provenance: CostProvenanceSchema,
  usd: NullableNumber,
  tokens: Type.Union([CallTokensSchema, Type.Null()]),
  startedAt: Type.String(),
}, { additionalProperties: false });

/** The calls of a group under each provenance, the known total (`null` without any known cost) and the token totals (`null`: never returned). */
const breakdownProperties = {
  calls: Count,
  byProvenance: Type.Object({
    provider_reported: Count, catalog_estimate: Count, subscription_equivalent: Count, not_executed: Count, unavailable: Count, unknown: Count,
  }, { additionalProperties: false }),
  knownTotalUsd: NullableNumber,
  subscriptionEquivalentUsd: NullableNumber,
  callsWithoutKnownCost: Count,
  tokens: Type.Object({
    callsReporting: Count,
    input: NullableNumber,
    output: NullableNumber,
    cacheRead: NullableNumber,
    cacheWrite: NullableNumber,
  }, { additionalProperties: false }),
};

export const CostBreakdownSchema = Type.Object(breakdownProperties, { additionalProperties: false });

export const ModelUseSchema = Type.Object({
  model: Type.Union([Type.String(), Type.Null()]),
  piAiVersion: Type.Union([Type.String(), Type.Null()]),
  accessMode: Type.Union([CostAccessModeSchema, Type.Null()]),
  calls: Count,
}, { additionalProperties: false });

export const RoleCostSchema = Type.Object({ ...breakdownProperties, role: ProviderRoleSchema, models: Type.Array(ModelUseSchema) }, { additionalProperties: false });

const sessionCostProperties = { ...breakdownProperties, roles: Type.Array(RoleCostSchema), callList: Type.Array(CallCostSchema) };

/** What a session, or the calls outside every session, consumed: totals, per role, and every call. */
export const SessionCostSchema = Type.Object(sessionCostProperties, { additionalProperties: false });

/** `GET /api/projects/:id/costs` (I09): per session in order of first call, and the calls of no session (pool, roadmap, performance proposals). */
export const ProjectCostsSchema = Type.Object({
  sessions: Type.Array(Type.Object({ sessionId: Type.String(), ...sessionCostProperties }, { additionalProperties: false })),
  outsideSessions: SessionCostSchema,
}, { additionalProperties: false });

/** Every call read once, by role, without the list of calls: the costs of the personal dashboard (I11). */
export const CostTotalsSchema = Type.Object({ ...breakdownProperties, roles: Type.Array(RoleCostSchema) }, { additionalProperties: false });

export type CostProvenance = Static<typeof CostProvenanceSchema>;
export type CostAccessMode = Static<typeof CostAccessModeSchema>;
export type CallTokens = Static<typeof CallTokensSchema>;
export type CallCost = Static<typeof CallCostSchema>;
export type CostBreakdown = Static<typeof CostBreakdownSchema>;
export type ModelUse = Static<typeof ModelUseSchema>;
export type RoleCost = Static<typeof RoleCostSchema>;
export type SessionCost = Static<typeof SessionCostSchema>;
export type ProjectCosts = Static<typeof ProjectCostsSchema>;
export type CostTotals = Static<typeof CostTotalsSchema>;

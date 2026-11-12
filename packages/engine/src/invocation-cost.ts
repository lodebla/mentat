import type { AttemptClass } from './provider-attempts';

/**
 * What one provider invocation cost and how we know it (decision tickets 21 and 23).
 * Missing data never becomes zero and a subscription never becomes a charge.
 */

export type CostProvenance =
  /** Amount communicated by the provider for this call. */
  | 'provider_reported'
  /** Tokens × catalogue price of a pay-per-use key. */
  | 'catalog_estimate'
  /** Tokens × catalogue price under a subscription: equivalent consumption, not a charge. */
  | 'subscription_equivalent'
  /** The request was certainly not executed: zero is a fact. */
  | 'not_executed'
  /** Local endpoint or model without a catalogue price. */
  | 'unavailable'
  /** Uncertain outcome, or tokens never returned. */
  | 'unknown';

export interface TokenUsage {
  readonly input: number;
  /** Includes reasoning tokens when the provider counts them as output. */
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  /** Informational: already part of `output`. */
  readonly reasoning?: number;
}

/** USD per million tokens, from the pi-ai catalogue version recorded with the invocation. */
export interface CatalogPrice {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface InvocationCostInput {
  readonly attemptClass: AttemptClass;
  readonly accessMode: 'api_key' | 'subscription' | 'local';
  /** Only what the provider actually returned. */
  readonly usage?: TokenUsage;
  readonly catalogPrice?: CatalogPrice;
  readonly providerReportedUsd?: number;
}

export interface InvocationCost {
  /** `null` when the cost is not known; never a placeholder zero. */
  readonly usd: number | null;
  readonly provenance: CostProvenance;
}

export function costOfInvocation(input: InvocationCostInput): InvocationCost {
  if (input.attemptClass === 'rejected' || input.attemptClass === 'configuration_error') return { usd: 0, provenance: 'not_executed' };
  if (input.attemptClass === 'uncertain') return { usd: null, provenance: 'unknown' };
  if (input.providerReportedUsd !== undefined) return { usd: input.providerReportedUsd, provenance: 'provider_reported' };
  if (!input.usage) return { usd: null, provenance: 'unknown' };
  if (input.accessMode === 'local' || !input.catalogPrice) return { usd: null, provenance: 'unavailable' };
  const { usage, catalogPrice: price } = input;
  const usd =
    (usage.input * price.input +
      usage.output * price.output +
      (usage.cacheRead ?? 0) * (price.cacheRead ?? price.input) +
      (usage.cacheWrite ?? 0) * (price.cacheWrite ?? price.input)) /
    1_000_000;
  return { usd, provenance: input.accessMode === 'subscription' ? 'subscription_equivalent' : 'catalog_estimate' };
}

export interface CostAggregate {
  readonly invocations: number;
  /** Provider-reported amounts plus catalogue estimates of pay-per-use calls. No currency conversion, no infrastructure. */
  readonly spentUsd: number;
  /** Equivalent consumption under subscriptions; not money owed. */
  readonly subscriptionEquivalentUsd: number;
  readonly byProvenance: Readonly<Record<CostProvenance, { readonly invocations: number; readonly usd: number | null }>>;
  /** Calls whose cost is not known (`unknown` or `unavailable`): the totals do not include them. */
  readonly withoutKnownCost: number;
}

const PROVENANCES: readonly CostProvenance[] = ['provider_reported', 'catalog_estimate', 'subscription_equivalent', 'not_executed', 'unavailable', 'unknown'];

export function aggregateCosts(costs: readonly InvocationCost[]): CostAggregate {
  const byProvenance = Object.fromEntries(
    PROVENANCES.map((provenance) => {
      const group = costs.filter((cost) => cost.provenance === provenance);
      const known = provenance !== 'unknown' && provenance !== 'unavailable';
      return [provenance, { invocations: group.length, usd: known ? group.reduce((sum, cost) => sum + (cost.usd ?? 0), 0) : null }];
    }),
  ) as Record<CostProvenance, { invocations: number; usd: number | null }>;
  return {
    invocations: costs.length,
    spentUsd: (byProvenance.provider_reported.usd ?? 0) + (byProvenance.catalog_estimate.usd ?? 0),
    subscriptionEquivalentUsd: byProvenance.subscription_equivalent.usd ?? 0,
    byProvenance,
    withoutKnownCost: byProvenance.unknown.invocations + byProvenance.unavailable.invocations,
  };
}

import { describe, expect, it } from 'vitest';
import { aggregateCosts, costOfInvocation } from './invocation-cost';

const usage = { input: 1_000, output: 500, cacheRead: 2_000, cacheWrite: 100, reasoning: 200 };
const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };

describe('costOfInvocation', () => {
  it('estimates a pay-per-use call from tokens and catalogue price without double counting reasoning', () => {
    const cost = costOfInvocation({ attemptClass: 'received', accessMode: 'api_key', usage, catalogPrice: price });
    expect(cost.provenance).toBe('catalog_estimate');
    expect(cost.usd).toBeCloseTo((1_000 * 3 + 500 * 15 + 2_000 * 0.3 + 100 * 3.75) / 1_000_000, 12);
  });

  it('prefers the amount communicated by the provider', () => {
    expect(costOfInvocation({ attemptClass: 'received', accessMode: 'api_key', usage, catalogPrice: price, providerReportedUsd: 0.0123 })).toEqual({ usd: 0.0123, provenance: 'provider_reported' });
  });

  it('marks subscription usage as equivalent consumption, not a charge', () => {
    const cost = costOfInvocation({ attemptClass: 'received', accessMode: 'subscription', usage, catalogPrice: price });
    expect(cost.provenance).toBe('subscription_equivalent');
    expect(cost.usd).toBeGreaterThan(0);
  });

  it('gives zero only to requests that were certainly not executed', () => {
    expect(costOfInvocation({ attemptClass: 'rejected', accessMode: 'api_key', catalogPrice: price })).toEqual({ usd: 0, provenance: 'not_executed' });
    expect(costOfInvocation({ attemptClass: 'configuration_error', accessMode: 'subscription' })).toEqual({ usd: 0, provenance: 'not_executed' });
  });

  it('never turns missing data into zero', () => {
    expect(costOfInvocation({ attemptClass: 'uncertain', accessMode: 'api_key', usage, catalogPrice: price })).toEqual({ usd: null, provenance: 'unknown' });
    expect(costOfInvocation({ attemptClass: 'uncertain', accessMode: 'api_key', providerReportedUsd: 0.4 })).toEqual({ usd: null, provenance: 'unknown' });
    expect(costOfInvocation({ attemptClass: 'failed', accessMode: 'api_key', catalogPrice: price })).toEqual({ usd: null, provenance: 'unknown' });
    expect(costOfInvocation({ attemptClass: 'received', accessMode: 'local', usage })).toEqual({ usd: null, provenance: 'unavailable' });
    expect(costOfInvocation({ attemptClass: 'received', accessMode: 'api_key', usage })).toEqual({ usd: null, provenance: 'unavailable' });
  });

  it('keeps the consumption actually known for a failed call', () => {
    const cost = costOfInvocation({ attemptClass: 'failed', accessMode: 'api_key', usage: { input: 1_000, output: 0 }, catalogPrice: price });
    expect(cost).toEqual({ usd: 0.003, provenance: 'catalog_estimate' });
  });
});

describe('aggregateCosts', () => {
  it('keeps charges, subscription equivalents and unknown costs apart', () => {
    const aggregate = aggregateCosts([
      { usd: 0.02, provenance: 'provider_reported' },
      { usd: 0.01, provenance: 'catalog_estimate' },
      { usd: 0.5, provenance: 'subscription_equivalent' },
      { usd: 0, provenance: 'not_executed' },
      { usd: null, provenance: 'unknown' },
      { usd: null, provenance: 'unknown' },
      { usd: null, provenance: 'unavailable' },
    ]);
    expect(aggregate.invocations).toBe(7);
    expect(aggregate.spentUsd).toBeCloseTo(0.03, 12);
    expect(aggregate.subscriptionEquivalentUsd).toBe(0.5);
    expect(aggregate.withoutKnownCost).toBe(3);
    expect(aggregate.byProvenance.unknown).toEqual({ invocations: 2, usd: null });
    expect(aggregate.byProvenance.unavailable).toEqual({ invocations: 1, usd: null });
    expect(aggregate.byProvenance.not_executed).toEqual({ invocations: 1, usd: 0 });
  });

  it('reports an empty period without inventing costs', () => {
    const aggregate = aggregateCosts([]);
    expect(aggregate).toMatchObject({ invocations: 0, spentUsd: 0, subscriptionEquivalentUsd: 0, withoutKnownCost: 0 });
    expect(aggregate.byProvenance.unknown.usd).toBeNull();
  });
});

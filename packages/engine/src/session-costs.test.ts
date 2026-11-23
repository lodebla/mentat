import { describe, expect, it } from 'vitest';
import { costOfRecordedCall, summariseProjectCosts, type RecordedCall } from './session-costs';

let counter = 0;
const call = (overrides: Partial<RecordedCall>): RecordedCall => ({
  callId: `c${++counter}`, sessionId: 's1', role: 'tutor', model: 'm', piAiVersion: '1.5.2', accessMode: 'api_key', status: 'received', provenance: 'catalog_estimate', usd: 0.01, tokens: { input: 100, output: 10 },
  startedAt: `2026-01-01T00:00:${String(counter % 60).padStart(2, '0')}.000Z`, ...overrides,
});

describe('costOfRecordedCall', () => {
  it('keeps the stored provenance and amount', () => {
    expect(costOfRecordedCall({ status: 'received', provenance: 'provider_reported', usd: 0.5 })).toEqual({ provenance: 'provider_reported', usd: 0.5 });
  });

  it('reads a never-executed request as zero, whatever amount was stored', () => {
    expect(costOfRecordedCall({ status: 'rejected', provenance: null, usd: null })).toEqual({ provenance: 'not_executed', usd: 0 });
    expect(costOfRecordedCall({ status: 'configuration_error', provenance: null, usd: null })).toEqual({ provenance: 'not_executed', usd: 0 });
    expect(costOfRecordedCall({ status: 'rejected', provenance: 'not_executed', usd: 3 })).toEqual({ provenance: 'not_executed', usd: 0 });
  });

  it('never turns a missing cost into zero: a call with no provenance, uncertain, unavailable or without its amount is not known', () => {
    expect(costOfRecordedCall({ status: 'sending', provenance: null, usd: null })).toEqual({ provenance: 'unknown', usd: null });
    expect(costOfRecordedCall({ status: 'failed', provenance: null, usd: null })).toEqual({ provenance: 'unknown', usd: null });
    expect(costOfRecordedCall({ status: 'uncertain', provenance: 'unknown', usd: 0.9 })).toEqual({ provenance: 'unknown', usd: null });
    expect(costOfRecordedCall({ status: 'received', provenance: 'unavailable', usd: 0 })).toEqual({ provenance: 'unavailable', usd: null });
    expect(costOfRecordedCall({ status: 'received', provenance: 'catalog_estimate', usd: null })).toEqual({ provenance: 'unknown', usd: null });
  });
});

describe('summariseProjectCosts', () => {
  const session = summariseProjectCosts([
    call({ role: 'tutor', provenance: 'provider_reported', usd: 0.25, tokens: { input: 1_000, output: 100, cacheRead: 400, cacheWrite: 50 } }),
    call({ role: 'tutor', provenance: 'catalog_estimate', usd: 0.125, tokens: { input: 500, output: 50, cacheRead: 100 } }),
    call({ role: 'tutor', provenance: 'unavailable', usd: null, accessMode: 'local', tokens: { input: 10, output: 1 } }),
    call({ role: 'reviewer', provenance: 'subscription_equivalent', usd: 0.0625, accessMode: 'subscription' }),
    call({ role: 'reviewer', status: 'failed', provenance: 'unknown', usd: null, tokens: null }),
    call({ role: 'solver', status: 'rejected', provenance: 'not_executed', usd: 0, tokens: null }),
    call({ role: 'solver', sessionId: 's2', status: 'uncertain', provenance: 'unknown', usd: null, tokens: null }),
    call({ role: 'roadmap_generator', sessionId: null, provenance: 'catalog_estimate', usd: 1 }),
  ]);
  const first = session.sessions.find((entry) => entry.sessionId === 's1')!;
  const role = (name: string) => first.roles.find((entry) => entry.role === name)!;

  it('counts every call under exactly one provenance, per role and per session', () => {
    expect(first.calls).toBe(6);
    for (const entry of [first, ...first.roles]) expect(Object.values(entry.byProvenance).reduce((sum, count) => sum + count, 0)).toBe(entry.calls);
    expect(role('tutor').byProvenance).toEqual({ provider_reported: 1, catalog_estimate: 1, subscription_equivalent: 0, not_executed: 0, unavailable: 1, unknown: 0 });
    expect(role('reviewer').byProvenance).toMatchObject({ subscription_equivalent: 1, unknown: 1 });
  });

  it('adds only known amounts and counts the others apart, without turning them into zero', () => {
    expect(role('tutor').knownTotalUsd).toBeCloseTo(0.375, 12);
    expect(role('tutor').callsWithoutKnownCost).toBe(1);
    expect(first.knownTotalUsd).toBeCloseTo(0.375, 12);
    expect(first.callsWithoutKnownCost).toBe(2);
  });

  it('keeps the subscription estimate apart from the amount spent', () => {
    expect(role('reviewer').subscriptionEquivalentUsd).toBeCloseTo(0.0625, 12);
    expect(role('reviewer').knownTotalUsd).toBeNull();
    expect(first.subscriptionEquivalentUsd).toBeCloseTo(0.0625, 12);
    expect(role('tutor').subscriptionEquivalentUsd).toBeNull();
  });

  it('shows zero with provenance «not executed» for a request that never ran, and nothing known when nothing ran', () => {
    expect(role('solver').knownTotalUsd).toBe(0);
    expect(role('solver').byProvenance.not_executed).toBe(1);
    expect(summariseProjectCosts([call({ status: 'uncertain', provenance: 'unknown', usd: null })]).sessions[0]!.knownTotalUsd).toBeNull();
  });

  it('keeps cache tokens apart and null where no call returned them', () => {
    expect(role('tutor').tokens).toEqual({ callsReporting: 3, input: 1_510, output: 151, cacheRead: 500, cacheWrite: 50 });
    expect(role('reviewer').tokens).toEqual({ callsReporting: 1, input: 100, output: 10, cacheRead: null, cacheWrite: null });
    expect(first.roles.find((entry) => entry.role === 'solver')!.tokens).toEqual({ callsReporting: 0, input: null, output: null, cacheRead: null, cacheWrite: null });
  });

  it('keeps the model, the pi-ai version and the access mode of each call, per role and per call', () => {
    expect(role('tutor').models).toEqual([
      { model: 'm', piAiVersion: '1.5.2', accessMode: 'api_key', calls: 2 },
      { model: 'm', piAiVersion: '1.5.2', accessMode: 'local', calls: 1 },
    ]);
    expect(first.callList.map((entry) => [entry.provenance, entry.usd])).toEqual([['provider_reported', 0.25], ['catalog_estimate', 0.125], ['unavailable', null], ['subscription_equivalent', 0.0625], ['unknown', null], ['not_executed', 0]]);
  });

  it('reads a call once: another session and the calls of no session stay out of the first', () => {
    expect(session.sessions.map((entry) => entry.sessionId)).toEqual(['s1', 's2']);
    expect(session.sessions[1]!.callsWithoutKnownCost).toBe(1);
    expect(session.outsideSessions.calls).toBe(1);
    expect(session.outsideSessions.knownTotalUsd).toBe(1);
  });
});

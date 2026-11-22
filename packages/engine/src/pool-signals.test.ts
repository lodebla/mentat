import { describe, expect, it } from 'vitest';
import { poolSignal, type PoolItemObservation, type PoolSignalThresholds } from './pool-signals';

const thresholds: PoolSignalThresholds = { minEvidence: 3, minGapPoints: 50, minRequestedOpenings: 2 };
const item = (evidences: number, passes: number, requestedOpenings = 0): PoolItemObservation => ({ evidences, passes, requestedOpenings });

describe('poolSignal', () => {
  it('flags a pass rate at least 50 points away from the peers, with every size', () => {
    const signal = poolSignal(item(4, 1), [item(5, 4), item(3, 3)], thresholds);
    expect(signal.passRateGap).toEqual({ status: 'flagged', gapPoints: expect.closeTo(-62.5, 10) });
    expect(signal).toMatchObject({ evidences: 4, passes: 1, passRate: 0.25, peers: { items: 2, evidences: 8, passes: 7, passRate: 0.875 }, flagged: true });
  });

  it('flags a gap of exactly 50 points and not one a hair below it', () => {
    expect(poolSignal(item(4, 4), [item(4, 2)], thresholds).passRateGap.status).toBe('flagged');
    expect(poolSignal(item(3, 3), [item(7, 4)], thresholds).passRateGap.status).toBe('below_threshold');
  });

  it('does not compare an item with fewer evidences than the threshold, but still shows its size and rate', () => {
    const signal = poolSignal(item(2, 0), [item(10, 10)], thresholds);
    expect(signal.passRateGap.status).toBe('insufficient_evidence');
    expect(signal).toMatchObject({ evidences: 2, passRate: 0, flagged: false });
  });

  it('says when there is nothing to compare an item with, and shows no rate for an item without evidence', () => {
    expect(poolSignal(item(5, 5), [], thresholds).passRateGap).toEqual({ status: 'no_peer_evidence', gapPoints: null });
    expect(poolSignal(item(5, 5), [item(0, 0)], thresholds).peers).toEqual({ items: 1, evidences: 0, passes: 0, passRate: null });
    expect(poolSignal(item(0, 0), [], thresholds).passRate).toBeNull();
  });

  it('flags the openings on request after errors by themselves, whatever the pass rate', () => {
    const signal = poolSignal(item(1, 1, 2), [], thresholds);
    expect(signal.requestedOpenings).toEqual({ count: 2, status: 'flagged' });
    expect(signal.passRateGap.status).toBe('insufficient_evidence');
    expect(signal.flagged).toBe(true);
    expect(poolSignal(item(1, 1, 1), [], thresholds).requestedOpenings.status).toBe('below_threshold');
  });

  it('reads the thresholds it is given: they are configuration, not constants', () => {
    expect(poolSignal(item(2, 0), [item(4, 4)], { minEvidence: 2, minGapPoints: 90, minRequestedOpenings: 1 }).passRateGap.status).toBe('flagged');
  });
});

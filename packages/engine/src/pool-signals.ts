/**
 * The statistical signals of the pool diagnostics (§7, spec «Diagnostica del pool»): an active item is compared only with the other active items of its
 * own key (target × revision × level × band), on valid, non-contested evidences. A signal never retires an item and never changes the selection: it is a
 * reading, always with its sizes, and its thresholds are initial and not calibrated.
 */

export interface PoolSignalThresholds {
  /** The least evidences of the item, for its pass rate to be compared at all. */
  readonly minEvidence: number;
  /** The least distance, in percentage points, between the pass rate of the item and the one of its peers. */
  readonly minGapPoints: number;
  /** The least openings on the learner's request that followed an error on the item. */
  readonly minRequestedOpenings: number;
}

/** What the evidences of one active item say: how many, how many passes, and the openings on request that followed an error on it. */
export interface PoolItemObservation {
  readonly evidences: number;
  readonly passes: number;
  readonly requestedOpenings: number;
}

export interface PoolSignal {
  readonly evidences: number;
  readonly passes: number;
  /** `null` when the item has no evidence: never a rate of zero. */
  readonly passRate: number | null;
  readonly peers: { readonly items: number; readonly evidences: number; readonly passes: number; readonly passRate: number | null };
  readonly passRateGap: {
    /** `insufficient_evidence`: fewer evidences of the item than the threshold; `no_peer_evidence`: nothing to compare it with. */
    readonly status: 'flagged' | 'below_threshold' | 'insufficient_evidence' | 'no_peer_evidence';
    /** Item rate minus peer rate, in percentage points, when both exist. */
    readonly gapPoints: number | null;
  };
  readonly requestedOpenings: { readonly count: number; readonly status: 'flagged' | 'below_threshold' };
  /** Either measure flagged. */
  readonly flagged: boolean;
}

const rateOf = (passes: number, evidences: number): number | null => evidences === 0 ? null : passes / evidences;

/** The reading of `item` against `peers`, the other active items of its key. */
export function poolSignal(item: PoolItemObservation, peers: readonly PoolItemObservation[], thresholds: PoolSignalThresholds): PoolSignal {
  const peerEvidences = peers.reduce((sum, peer) => sum + peer.evidences, 0);
  const peerPasses = peers.reduce((sum, peer) => sum + peer.passes, 0);
  const passRate = rateOf(item.passes, item.evidences);
  const peerRate = rateOf(peerPasses, peerEvidences);
  let status: PoolSignal['passRateGap']['status'];
  let gapPoints: number | null = null;
  // One division of exact integers: a gap that is exactly the threshold is never read a hair under it, nor a gap under it up to it.
  if (item.evidences > 0 && peerEvidences > 0) gapPoints = ((item.passes * peerEvidences - peerPasses * item.evidences) * 100) / (item.evidences * peerEvidences);
  if (item.evidences < thresholds.minEvidence) status = 'insufficient_evidence';
  else if (peerEvidences === 0) status = 'no_peer_evidence';
  else {
    // Exact on integers: |passes/n − peerPasses/peerN| · 100 ≥ gap, without the rounding of the two rates.
    const distance = Math.abs(item.passes * peerEvidences - peerPasses * item.evidences) * 100;
    status = distance >= thresholds.minGapPoints * item.evidences * peerEvidences ? 'flagged' : 'below_threshold';
  }
  const openings = item.requestedOpenings >= thresholds.minRequestedOpenings ? 'flagged' : 'below_threshold';
  return {
    evidences: item.evidences, passes: item.passes, passRate,
    peers: { items: peers.length, evidences: peerEvidences, passes: peerPasses, passRate: peerRate },
    passRateGap: { status, gapPoints }, requestedOpenings: { count: item.requestedOpenings, status: openings },
    flagged: status === 'flagged' || openings === 'flagged',
  };
}

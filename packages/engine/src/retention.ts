import { Rating } from 'ts-fsrs';
import { compareMemoryObservations, type MemoryObservation, type RecallOutcome } from './memory';

/**
 * The memory chronology of a project (Iterazione spec, «Ricordo osservato» and «Ritenzione»): what each answer is for memory, read from the
 * recall outcome and the FSRS rating persisted on its evidence (E05), never derived again from the didactic verdict, with the real delay
 * since the previous valid memory observation of the same target on the same revision. Observed recall and the retention windows read this
 * one chronology.
 */

const DAY_MS = 86_400_000;

/** Observed retention at about 7, 30 and 90 days, inclusive, on actual elapsed time, never on `plannedFor`. */
export const RETENTION_WINDOWS = Object.freeze([
  Object.freeze({ measureId: 'retention_7d', days: 7, minDays: 5, maxDays: 9 }),
  Object.freeze({ measureId: 'retention_30d', days: 30, minDays: 25, maxDays: 35 }),
  Object.freeze({ measureId: 'retention_90d', days: 90, minDays: 80, maxDays: 100 }),
]);

export type RetentionWindowBounds = (typeof RETENTION_WINDOWS)[number];

export interface MemoryEvidence extends MemoryObservation {
  /** Persisted with the rating when the evidence was born: `success` goes with Good, `failure` with Again. */
  readonly recallOutcome: RecallOutcome | null;
}

export type MemoryStep =
  /** The first valid memory observation of the target: an anchor, nothing to recall yet. */
  | { readonly kind: 'first'; readonly observation: MemoryEvidence; readonly delayDays: null }
  /** A valid memory observation after a valid one on the same revision. */
  | { readonly kind: 'recall'; readonly observation: MemoryEvidence; readonly delayDays: number; readonly success: boolean }
  /** A valid memory observation with no anchor on its revision, after one on another revision: reported apart, and the anchor of its revision. */
  | { readonly kind: 'different_revision'; readonly observation: MemoryEvidence; readonly delayDays: number }
  /** No memory measured (no rating, outcome and rating disagree, or after a clarification): neither a recall nor an anchor. */
  | { readonly kind: 'ineligible'; readonly observation: MemoryEvidence; readonly delayDays: number | null }
  /** Contested or invalidated evidence: neither a recall nor an anchor. */
  | { readonly kind: 'not_active'; readonly observation: MemoryEvidence; readonly delayDays: number | null };

function persistedRecall(observation: MemoryEvidence): 'success' | 'failure' | null {
  if (observation.recallOutcome === 'success' && observation.rating === Rating.Good) return 'success';
  if (observation.recallOutcome === 'failure' && observation.rating === Rating.Again) return 'failure';
  return null;
}

/**
 * Every observation in real answer order, each with the delay since the last valid memory observation of its target on its revision. An
 * answer on another revision, such as the late answer to an administration still open when a patch revised the target, is measured from
 * the anchor of its own revision and never replaces the anchor of the others; the latest anchor on another revision only gives the delay of
 * an answer that has none on its own.
 */
export function memoryChronology(observations: readonly MemoryEvidence[]): MemoryStep[] {
  const ordered = observations.toSorted(compareMemoryObservations);
  const anchors = new Map<string, Map<string, number>>();
  return ordered.map((observation): MemoryStep => {
    const at = Date.parse(observation.answeredAt);
    const revisions = anchors.get(observation.targetId) ?? new Map<string, number>();
    const own = revisions.get(observation.targetRevision);
    const anchor = own ?? (revisions.size > 0 ? Math.max(...revisions.values()) : undefined);
    const delayDays = anchor === undefined ? null : (at - anchor) / DAY_MS;
    if (observation.validity !== 'active') return { kind: 'not_active', observation, delayDays };
    const outcome = persistedRecall(observation);
    if (outcome === null || observation.afterClarification) return { kind: 'ineligible', observation, delayDays };
    anchors.set(observation.targetId, revisions.set(observation.targetRevision, at));
    if (delayDays === null) return { kind: 'first', observation, delayDays: null };
    if (own === undefined) return { kind: 'different_revision', observation, delayDays };
    return { kind: 'recall', observation, delayDays, success: outcome === 'success' };
  });
}

export type RetentionCounts = {
  readonly days: number;
  readonly minDays: number;
  readonly maxDays: number;
  readonly sampleSize: number;
  /** Distinct targets behind the counted attempts, across their revisions. */
  readonly observedTargets: number;
  /** The real delays of the counted recalls, in answer order. */
  readonly observedDelaysDays: readonly number[];
  /** Targets whose last valid observation is still too recent for the window at the end of the range: not yet observable, not missing. */
  readonly notYetObservable: number;
  /** Since the last valid observation of each current revision, with no newer measurement by the end of the range. */
  readonly inWindow: number;
  readonly pastWindow: number;
  /** Answers at the window's delay kept out of the rate. */
  readonly excluded: { readonly differentRevision: number; readonly ineligible: number; readonly notActive: number };
} & (
  | { readonly status: 'assessable'; readonly successes: number; readonly failures: number; readonly rate: number }
  /** No eligible recall in the window: «non valutabile», neither zero nor passed. */
  | { readonly status: 'not_assessable'; readonly successes: null; readonly failures: null; readonly rate: null }
);

const answeredIn = (step: MemoryStep, range: { readonly from: string; readonly to: string }) => step.observation.answeredAt >= range.from && step.observation.answeredAt <= range.to;
const fits = (bounds: RetentionWindowBounds, delayDays: number) => delayDays >= bounds.minDays && delayDays <= bounds.maxDays;

/** One pass supplies both the measure and the exact observations needed for its revision history.
 * Ages at the end of the range describe current targets, never attempts in the denominator. */
export function retentionWindow(steps: readonly MemoryStep[], bounds: RetentionWindowBounds, range: { readonly from: string; readonly to: string }, sinceLastObservationDays: readonly number[]): { counts: RetentionCounts; recalls: MemoryEvidence[] } {
  const recalls: MemoryEvidence[] = [];
  const targets = new Set<string>();
  const observedDelaysDays: number[] = [];
  const excluded = { differentRevision: 0, ineligible: 0, notActive: 0 };
  let successes = 0;
  for (const step of steps) {
    if (step.delayDays === null || !fits(bounds, step.delayDays) || !answeredIn(step, range)) continue;
    switch (step.kind) {
      case 'recall':
        recalls.push(step.observation);
        targets.add(step.observation.targetId);
        observedDelaysDays.push(step.delayDays);
        if (step.success) successes++;
        break;
      case 'different_revision': excluded.differentRevision++; break;
      case 'ineligible': excluded.ineligible++; break;
      case 'not_active': excluded.notActive++; break;
    }
  }
  let notYetObservable = 0;
  let inWindow = 0;
  for (const days of sinceLastObservationDays) {
    if (days < bounds.minDays) notYetObservable++;
    else if (days <= bounds.maxDays) inWindow++;
  }
  const sampleSize = recalls.length;
  const counts: RetentionCounts = {
    days: bounds.days, minDays: bounds.minDays, maxDays: bounds.maxDays,
    ...(sampleSize > 0
      ? { status: 'assessable' as const, successes, failures: sampleSize - successes, rate: successes / sampleSize }
      : { status: 'not_assessable' as const, successes: null, failures: null, rate: null }),
    sampleSize, observedTargets: targets.size, observedDelaysDays, excluded,
    notYetObservable, inWindow, pastWindow: sinceLastObservationDays.length - notYetObservable - inWindow,
  };
  return { counts, recalls };
}

/** The real delays of the eligible recalls answered in `range` that fit no retention window: reported apart, never as failures. */
export function delaysOutsideRetentionWindows(steps: readonly MemoryStep[], range: { readonly from: string; readonly to: string }): number[] {
  return steps.flatMap((step) => step.kind === 'recall' && answeredIn(step, range) && !RETENTION_WINDOWS.some((bounds) => fits(bounds, step.delayDays)) ? [step.delayDays] : []);
}

import { Rating } from 'ts-fsrs';
import type { MemoryObservation } from './memory';

/**
 * Retention at about 7 and 30 days (Iterazione spec, «Ritenzione»): the share of
 * FSRS-eligible recalls that succeeded, by the real delay since the previous valid memory
 * observation of the same target revision. Reads the rating persisted on the evidence;
 * never re-derives it and never uses `plannedFor`.
 */

export const RETENTION_METRIC_VERSION = 'retention-windows-v1';

export const RETENTION_WINDOWS = {
  days7: { minDays: 5, maxDays: 9 },
  days30: { minDays: 25, maxDays: 35 },
} as const;

export type RetentionWindowName = keyof typeof RETENTION_WINDOWS;

export interface RetentionRecall {
  readonly evidenceId: string;
  readonly targetId: string;
  readonly success: boolean;
  readonly delayDays: number;
}

export type RetentionWindow =
  | {
      readonly status: 'measured';
      readonly successes: number;
      readonly failures: number;
      readonly total: number;
      readonly rate: number;
      readonly recalls: readonly RetentionRecall[];
      readonly notYetObservable: number;
    }
  /** No observation in the window: neither zero nor passed. */
  | { readonly status: 'not_evaluable'; readonly total: 0; readonly recalls: readonly []; readonly notYetObservable: number };

export interface RetentionReport {
  readonly version: typeof RETENTION_METRIC_VERSION;
  readonly windows: Readonly<Record<RetentionWindowName, RetentionWindow>>;
  /** Reported apart from both windows, never as failures. */
  readonly excluded: {
    /** Eligible recalls whose real delay falls in neither window. */
    readonly outsideWindows: readonly RetentionRecall[];
    /** Recalls whose only earlier valid observations are on another revision of the target. */
    readonly differentRevision: number;
    /** Answers that do not measure memory or came after a clarification. */
    readonly ineligible: number;
    /** Contested or invalidated evidence. */
    readonly notActive: number;
  };
}

const DAY_MS = 86_400_000;

function windowOf(delayDays: number): RetentionWindowName | undefined {
  return (Object.keys(RETENTION_WINDOWS) as RetentionWindowName[]).find(
    (name) => delayDays >= RETENTION_WINDOWS[name].minDays && delayDays <= RETENTION_WINDOWS[name].maxDays,
  );
}

/**
 * `now` only tells which targets are still too recent to be observed in a window; the
 * passing of time alone never creates an observation.
 */
export function measureRetention(observations: readonly MemoryObservation[], now: Date): RetentionReport {
  const ordered = [...observations].sort(
    (left, right) => Date.parse(left.answeredAt) - Date.parse(right.answeredAt) || left.sequence - right.sequence,
  );
  const inWindow: Record<RetentionWindowName, RetentionRecall[]> = { days7: [], days30: [] };
  const outsideWindows: RetentionRecall[] = [];
  let differentRevision = 0;
  let ineligible = 0;
  let notActive = 0;
  /** Last valid memory observation per target, with the revisions seen so far. */
  const lastValid = new Map<string, { revision: string; at: number }>();

  for (const observation of ordered) {
    if (observation.validity !== 'active') {
      notActive += 1;
      continue;
    }
    if (observation.rating === null || observation.afterClarification) {
      ineligible += 1;
      continue;
    }
    const at = Date.parse(observation.answeredAt);
    const previous = lastValid.get(observation.targetId);
    lastValid.set(observation.targetId, { revision: observation.targetRevision, at });
    if (!previous) continue; // first observation of the target: nothing to recall yet
    if (previous.revision !== observation.targetRevision) {
      differentRevision += 1;
      continue;
    }
    const recall: RetentionRecall = {
      evidenceId: observation.id,
      targetId: observation.targetId,
      success: observation.rating === Rating.Good,
      delayDays: (at - previous.at) / DAY_MS,
    };
    const name = windowOf(recall.delayDays);
    (name ? inWindow[name] : outsideWindows).push(recall);
  }

  const window = (name: RetentionWindowName): RetentionWindow => {
    const recalls = inWindow[name];
    const notYetObservable = [...lastValid.values()].filter((last) => (now.getTime() - last.at) / DAY_MS < RETENTION_WINDOWS[name].minDays).length;
    if (recalls.length === 0) return { status: 'not_evaluable', total: 0, recalls: [], notYetObservable };
    const successes = recalls.filter((recall) => recall.success).length;
    return { status: 'measured', successes, failures: recalls.length - successes, total: recalls.length, rate: successes / recalls.length, recalls, notYetObservable };
  };

  return {
    version: RETENTION_METRIC_VERSION,
    windows: { days7: window('days7'), days30: window('days30') },
    excluded: { outsideWindows, differentRevision, ineligible, notActive },
  };
}

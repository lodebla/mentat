/**
 * The events after which what the tester Elo panels show (the ratings and updates of I04, the comparison of I10) can have changed: an administration
 * with its prediction, the evaluation of its answer (completed, failed, retried), the contestation that replays the scope, an erasure that removes
 * administrations, and the roadmap whose targets the ratings list. Any other (the conversation, an answer being submitted, a clarification) leaves
 * both readings as they are: the panels do not reload for it.
 */
const TESTER_ELO_EVENTS: ReadonlySet<string> = new Set([
  'exercise_administered', 'exercise_evaluation_completed', 'exercise_evaluation_failed', 'exercise_evaluation_retried', 'exercise_evaluation_contested',
  'session_support_deleted', 'project_support_deleted', 'roadmap_approved', 'roadmap_patch_applied', 'repository_update_completed',
]);

export const affectsTesterElo = (eventType: string): boolean => TESTER_ELO_EVENTS.has(eventType);

/** What moves the revision of a project's tester Elo readings: a fact that can change them, or a resynchronisation. */
export type EloReadingSignal = { readonly kind: 'event'; readonly projectId: string; readonly type: string } | { readonly kind: 'resync'; readonly projectId: string };

/**
 * The revisions after a signal, for the readings that `affects` says an event can change (the Elo ones here, the pool diagnostics in `tester-pool-events.ts`). A resynchronisation moves it too: the stream recovers by a snapshot and restarts from its cursor, so the facts it skipped (a
 * contestation made while it was down, an evaluation) are never announced and only a reload shows them. An ordinary fact returns the same map: no state change, no reload.
 */
export function revisionsAfter(current: ReadonlyMap<string, number>, signal: EloReadingSignal, affects: (eventType: string) => boolean): ReadonlyMap<string, number> {
  if (signal.kind === 'event' && !affects(signal.type)) return current;
  return new Map(current).set(signal.projectId, (current.get(signal.projectId) ?? 0) + 1);
}

export const nextEloRevisions = (current: ReadonlyMap<string, number>, signal: EloReadingSignal): ReadonlyMap<string, number> => revisionsAfter(current, signal, affectsTesterElo);

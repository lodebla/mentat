/**
 * The events after which what the tester Elo panels show (the ratings and updates of I04, the comparison of I10) can have changed: an administration
 * with its prediction, the evaluation of its answer (completed, failed, retried), the contestation that replays the scope, an erasure that removes
 * administrations, and the roadmap whose targets the ratings list. Any other (the conversation, an answer being submitted, a clarification) leaves
 * both readings as they are: the panels do not reload for it.
 */
const TESTER_ELO_EVENTS: ReadonlySet<string> = new Set([
  'exercise_administered', 'exercise_evaluation_completed', 'exercise_evaluation_failed', 'exercise_evaluation_retried', 'exercise_evaluation_contested',
  'session_support_deleted', 'project_support_deleted', 'roadmap_approved', 'roadmap_patch_applied',
]);

export const affectsTesterElo = (eventType: string): boolean => TESTER_ELO_EVENTS.has(eventType);

import { revisionsAfter, type EloReadingSignal } from './tester-elo-events';

/**
 * The events after which the pool diagnostics (I05) can have changed: the preparations and their outcome, the retirement of an item and the target put under review, an evaluation
 * or its contestation (the evidences the signals count), a question about an exercise, an opening that a session switch records on the learner's request, an erasure, and the
 * roadmap whose targets the pool stands for. The conversation and the answer being submitted leave it as it is: the panel does not reload for them.
 */
const POOL_DIAGNOSTICS_EVENTS: ReadonlySet<string> = new Set([
  'exercise_preparation_requested', 'exercise_preparation_accepted', 'exercise_preparation_in_progress', 'exercise_preparation_completed', 'exercise_preparation_failed',
  'exercise_item_retired', 'exercise_target_review_required', 'exercise_evaluation_completed', 'exercise_evaluation_failed', 'exercise_evaluation_contested',
  'exercise_clarification_requested', 'exercise_clarification_answered', 'session_switched', 'session_support_deleted', 'project_support_deleted',
  'attachment_archived', 'attachment_deleted', 'attachment_restored', 'roadmap_approved', 'roadmap_patch_applied',
]);

export const affectsPoolDiagnostics = (eventType: string): boolean => POOL_DIAGNOSTICS_EVENTS.has(eventType);

/** The revisions of the pool diagnostics after a signal; a resynchronisation moves them too, for the facts the stream skipped (see `revisionsAfter`). */
export const nextPoolRevisions = (current: ReadonlyMap<string, number>, signal: EloReadingSignal): ReadonlyMap<string, number> => revisionsAfter(current, signal, affectsPoolDiagnostics);

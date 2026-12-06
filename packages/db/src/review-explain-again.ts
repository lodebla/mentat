import type { Pool, PoolClient } from 'pg';
import { decideExplainAgain } from '@mentat/engine';
import { explainAgainLabel } from './assessment-runs';
import { reviewItemServable } from './exercise-administration';
import { readEvidenceValidityEvents, readProjectEvidence } from './learning-progress';
import type { StoredReviewItem } from './review-plan';

type Queryable = Pool | PoolClient;

/** What a review is read for to find its next trial. */
export interface ReviewProgress {
  readonly project_id: string;
  readonly status: string;
  readonly position: number;
  readonly items: readonly StoredReviewItem[];
  readonly session_id: string | null;
  readonly estimated_seconds: number;
}

/**
 * The first planned item from `fromIndex` that the review serves, within the time it still holds: `serve` answers for one item, null when
 * it cannot. Passed over: an item `serve` refuses (no eligible exercise that fits) and a target another review session of the project still
 * has shown or in evaluation (a target is never in two review sessions at once). «Prossimo ripasso» administers through it; the offer
 * reads through it, so that it names the trial that will really come (FIXV05).
 */
export async function firstServedItem<T>(
  client: Queryable, review: ReviewProgress, sessionId: string, fromIndex: number, serve: (item: StoredReviewItem, remainingSeconds: number) => Promise<T | null>,
): Promise<{ readonly index: number; readonly value: T } | null> {
  const spent = await client.query<{ seconds: string }>(
    "SELECT COALESCE(sum((item->>'estimatedDurationSeconds')::integer), 0) AS seconds FROM exercise_administrations WHERE session_id = $1", [sessionId],
  );
  const remaining = Number(review.estimated_seconds) - Number(spent.rows[0]?.seconds ?? 0);
  for (let index = fromIndex; index < review.items.length; index++) {
    const item = review.items[index]!;
    if (remaining <= 0) break;
    const engaged = await client.query(
      `SELECT 1 FROM exercise_administrations a
       WHERE a.project_id = $1 AND a.target_id = $2 AND a.session_id IS DISTINCT FROM $3
         AND EXISTS (SELECT 1 FROM learning_sessions s WHERE s.id = a.session_id AND s.kind = 'review')
         AND (a.evaluation_status IN ('awaiting_answer', 'pending') OR EXISTS (SELECT 1 FROM exercise_evaluation_runs r WHERE r.exercise_id = a.id AND r.status = 'active'))
       LIMIT 1`, [review.project_id, item.targetId, sessionId],
    );
    if (engaged.rowCount) continue;
    const value = await serve(item, remaining);
    if (value !== null) return { index, value };
  }
  return null;
}

export interface ExplainAgainOfferView {
  readonly label: typeof explainAgainLabel;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
}

/** «Spiegami di nuovo questo» before a trial of this planned item, as of `now`: the engine decides on the project's valid evidence. */
export async function reviewItemExplainAgain(client: Queryable, projectId: string, item: StoredReviewItem, now: Date): Promise<ExplainAgainOfferView | null> {
  const { targetId, targetRevision, level } = item;
  const decision = decideExplainAgain({
    targetId, targetRevision, level, now, source: 'review', trialOpen: false,
    evidence: await readProjectEvidence(client, projectId), validityEvents: await readEvidenceValidityEvents(client, projectId),
  });
  return decision.offer ? { label: explainAgainLabel, targetId, targetRevision, level } : null;
}

/**
 * The offer of a started review before its next trial, only while no trial of its session is open: the item «Prossimo ripasso» would
 * present now, past the planned items it would skip. It never blocks, grades or skips that trial.
 */
export async function reviewExplainAgain(client: Queryable, review: ReviewProgress, now: Date): Promise<ExplainAgainOfferView | null> {
  const sessionId = review.session_id;
  if (review.status !== 'started' || !sessionId || await reviewTrialOpen(client, sessionId)) return null;
  const next = await firstServedItem(client, review, sessionId, Number(review.position), async (item, remainingSeconds) =>
    await reviewItemServable(client, { projectId: review.project_id, targetId: item.targetId, level: item.level, now, sessionId, maxDurationSeconds: remainingSeconds, targetRevision: item.targetRevision }) ? item : null);
  return next ? reviewItemExplainAgain(client, review.project_id, next.value, now) : null;
}

/** A trial of this review session is open: unanswered, being evaluated, or waiting for the learner's difficulty. */
export async function reviewTrialOpen(client: Queryable, sessionId: string): Promise<boolean> {
  const open = await client.query(
    "SELECT 1 FROM exercise_administrations WHERE session_id = $1 AND (evaluation_status IN ('awaiting_answer', 'pending') OR difficulty_status = 'pending') LIMIT 1",
    [sessionId],
  );
  return Boolean(open.rowCount);
}

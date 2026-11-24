import type { Pool, PoolClient } from 'pg';
import { decideExplainAgain } from '@mentat/engine';
import { explainAgainLabel } from './assessment-runs';
import { readEvidenceValidityEvents, readProjectEvidence } from './learning-progress';
import type { StoredReviewItem } from './review-plan';

type Queryable = Pool | PoolClient;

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
 * The offer of a started review before its next planned trial (`items[position]`), only while no trial of its session is open: it stands
 * exactly when «Prossimo ripasso» would present that trial, and never blocks, grades or skips it.
 */
export async function reviewExplainAgain(
  client: Queryable,
  review: { readonly project_id: string; readonly status: string; readonly position: number; readonly items: readonly StoredReviewItem[]; readonly session_id: string | null },
  now: Date,
): Promise<ExplainAgainOfferView | null> {
  const item = review.items[Number(review.position)];
  return review.status !== 'started' || !review.session_id || !item || await reviewTrialOpen(client, review.session_id)
    ? null : reviewItemExplainAgain(client, review.project_id, item, now);
}

/** A trial of this review session is open: unanswered, being evaluated, or waiting for the learner's difficulty. */
export async function reviewTrialOpen(client: Queryable, sessionId: string): Promise<boolean> {
  const open = await client.query(
    "SELECT 1 FROM exercise_administrations WHERE session_id = $1 AND (evaluation_status IN ('awaiting_answer', 'pending') OR difficulty_status = 'pending') LIMIT 1",
    [sessionId],
  );
  return Boolean(open.rowCount);
}

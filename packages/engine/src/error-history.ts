export interface ErrorAttempt {
  readonly id: string;
  readonly targetId: string;
  readonly targetRevision: string;
  readonly level: 1 | 2 | 3;
  readonly review: ErrorReview | null;
}

interface ErrorReview {
  readonly rubric: readonly { readonly id: string; readonly text: string }[];
  readonly criteria: readonly { readonly id: string; readonly met: boolean }[];
  readonly misconceptions: readonly { readonly text: string; readonly quote: string; readonly criterionId?: string | null }[];
}

export type RecentError = {
  readonly targetId: string;
  readonly evidenceId: string;
  readonly criterionId: string;
  readonly misconceptionIndex: number;
} & (
  | { readonly kind: 'observed' }
  | { readonly kind: 'repeated'; readonly previousEvidenceId: string }
  | { readonly kind: 'after_success'; readonly previousEvidenceId: string; readonly metEvidenceId: string }
);

function key(text: string): string {
  return text.normalize('NFC').trim();
}

function uniqueCriterionId(review: ErrorReview, criterionText: string): string | null {
  let found: string | null = null;
  for (const criterion of review.rubric) {
    if (key(criterion.text) !== criterionText) continue;
    if (found !== null) return null;
    found = criterion.id;
  }
  return found;
}

function documentedErrorIndex(review: ErrorReview, criterionId: string, errorKey?: string): number {
  return review.misconceptions.findIndex((m) => {
    if (m.criterionId !== criterionId || m.quote.trim() === '') return false;
    const text = key(m.text);
    return text !== '' && (errorKey === undefined || text === errorKey);
  });
}

function latestError(attempts: readonly ErrorAttempt[], index: number, review: ErrorReview): RecentError | null {
  const attempt = attempts[index]!;
  const point = review.rubric.find((r) => review.criteria.find((result) => result.id === r.id)?.met === false);
  if (!point) return null;
  const criterionKey = key(point.text);
  if (criterionKey === '' || uniqueCriterionId(review, criterionKey) === null) return null;
  const misconceptionIndex = documentedErrorIndex(review, point.id);
  if (misconceptionIndex < 0) return null;
  const errorKey = key(review.misconceptions[misconceptionIndex]!.text);
  const base = { targetId: attempt.targetId, evidenceId: attempt.id, criterionId: point.id, misconceptionIndex };

  let metEvidenceId: string | null = null;
  for (let i = index + 1; i < attempts.length; i += 1) {
    const previous = attempts[i]!;
    const comparable =
      previous.targetId === attempt.targetId &&
      previous.targetRevision === attempt.targetRevision &&
      previous.level === attempt.level;
    if (!previous.review || !comparable) continue;
    const criterionId = uniqueCriterionId(previous.review, criterionKey);
    if (criterionId === null) continue;
    const met = previous.review.criteria.find((result) => result.id === criterionId)?.met;
    if (met === false && documentedErrorIndex(previous.review, criterionId, errorKey) >= 0) {
      return metEvidenceId === null
        ? { ...base, kind: 'repeated', previousEvidenceId: previous.id }
        : { ...base, kind: 'after_success', previousEvidenceId: previous.id, metEvidenceId };
    }
    if (met) metEvidenceId ??= previous.id;
  }
  return { ...base, kind: 'observed' };
}

export function recentErrors(newestFirst: readonly ErrorAttempt[], recentCount: number): RecentError[] {
  const seen = new Set<string>();
  const errors: RecentError[] = [];
  const visible = Math.min(recentCount, newestFirst.length);
  for (let i = 0; i < visible; i += 1) {
    const attempt = newestFirst[i]!;
    if (seen.has(attempt.targetId)) continue;
    seen.add(attempt.targetId);
    if (!attempt.review) continue;
    const error = latestError(newestFirst, i, attempt.review);
    if (error) errors.push(error);
  }
  return errors;
}

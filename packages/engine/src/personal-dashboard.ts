/**
 * The descriptive areas of the personal dashboard (I11, §17.3): how a cycle that ended without a verdict is told apart, and how the validity of an
 * artifact and of a reference to the code is read from the facts already recorded. Pure: no clock, no I/O, no threshold and no penalty.
 */

/** A cycle closed in error has no verdict: the Reviewer answered something unusable, the answer never arrived (a technical failure), or the item could not be scored. */
export type EvaluationFailureKind = 'reviewer_error' | 'technical' | 'invalid_item';

/** The invocation that ended an errored cycle, as recorded: its class, cause and validation. */
export interface EndingInvocation {
  readonly attemptClass: string | null;
  readonly cause: string | null;
  readonly validation: string | null;
}

/**
 * A Reviewer error is a cycle whose last invocation came back from the Reviewer and could not be used as a verdict: refused by the validation of the verdict,
 * or an output that is not one (`invalid_output`). A cycle closed because the closed scorer could not apply to the item (`invalid_item`) is a problem of the
 * content, neither of the Reviewer nor technical. Every other ending (a provider fault or rejection, an uncertain or missing answer, an unavailability, an
 * interruption, a configuration problem, no invocation at all) is a technical failure: the last invocation decides, so a refused answer followed only by
 * rejections of a busy provider ended for the provider. None is ever a `fail`.
 */
export function evaluationFailureKind(ending: EndingInvocation | null, failureReason: string | null = null): EvaluationFailureKind {
  if (failureReason === 'invalid_item') return 'invalid_item';
  if (!ending) return 'technical';
  if (ending.attemptClass === 'received' && ending.validation === 'refused') return 'reviewer_error';
  return ending.attemptClass === 'failed' && ending.cause === 'invalid_output' ? 'reviewer_error' : 'technical';
}

export type ArtifactValidity = 'valid' | 'pending' | 'not_prepared' | 'reported' | 'broken' | 'retired';

/**
 * A generated visual artifact as the learner can trust it: `valid` once it passed the controls and nothing has happened to it since; `reported` by the learner,
 * `broken` when the browser could not show it (the latest of the two counts), `retired` when it refers to an earlier copy of the code; `not_prepared` when no
 * attempt passed the controls (the text stood in for it), `pending` while it is being prepared.
 */
export function artifactValidity(artifact: { readonly status: string; readonly retired: boolean; readonly outcome: string | null }): ArtifactValidity {
  if (artifact.retired) return 'retired';
  if (artifact.outcome === 'browser_failure') return 'broken';
  if (artifact.outcome === 'report') return 'reported';
  if (artifact.status === 'ready') return 'valid';
  return artifact.status === 'fallback' ? 'not_prepared' : 'pending';
}

export interface CodeReference {
  readonly path: string;
  readonly startLine?: number;
  readonly endLine?: number;
}

export type CodeReferenceValidity = 'valid' | 'moved' | 'renamed' | 'changed' | 'deleted';

/** One reference of the report written when the current copy of the repository replaced the previous one (G18). */
export type ReferenceChange =
  | { readonly reference: CodeReference; readonly status: 'moved' | 'renamed'; readonly updatedReference: CodeReference }
  | { readonly reference: CodeReference; readonly status: 'changed' | 'deleted' };

/** `path:start-end`, `path:line` or `path`. */
export function codeReferenceText(reference: CodeReference): string {
  if (reference.startLine === undefined) return reference.path;
  return reference.endLine === undefined || reference.endLine === reference.startLine
    ? `${reference.path}:${reference.startLine}` : `${reference.path}:${reference.startLine}-${reference.endLine}`;
}

/**
 * The references to the code the roadmap in force holds, each with what the comparison of the current copy said about it: `valid` when it did not
 * mention it (or there was no earlier copy), `moved` or `renamed` when it was updated to its new place (or still points to the old one), `changed` when
 * its lines changed, `deleted` when they are gone. A deleted reference the roadmap no longer holds is still a case to check and is listed too. Each
 * reference appears once.
 */
export function codeReferenceValidities(references: readonly CodeReference[], changes: readonly ReferenceChange[]): { reference: string; validity: CodeReferenceValidity }[] {
  const byReference = new Map<string, CodeReferenceValidity>();
  for (const change of changes) byReference.set(codeReferenceText(change.reference), change.status);
  // The new place of a moved or renamed reference wins over another reference that once had that text.
  for (const change of changes) if (change.status === 'moved' || change.status === 'renamed') byReference.set(codeReferenceText(change.updatedReference), change.status);
  const listed = new Map<string, CodeReferenceValidity>();
  for (const reference of references) {
    const text = codeReferenceText(reference);
    if (!listed.has(text)) listed.set(text, byReference.get(text) ?? 'valid');
  }
  for (const change of changes) {
    const text = codeReferenceText(change.reference);
    if (change.status === 'deleted' && !listed.has(text)) listed.set(text, 'deleted');
  }
  return [...listed].map(([reference, validity]) => ({ reference, validity }));
}

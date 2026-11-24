import { outcomeOfCriteria, type ExerciseScoringOutcome, type ReviewerFlag } from './exercises';

/**
 * The controlled reference set of the Reviewer (§9; I15). A case is a reference only after a human evaluation: a domain expert who does
 * not write the Reviewer prompt checks question, criteria and reference answer and gives a verdict criterion by criterion. The human
 * outcome is derived with the product rule, never typed in.
 */
export const REFERENCE_CATEGORIES = ['concise_correct', 'paraphrase', 'fluent_wrong', 'conceptual_error', 'pass_partial_boundary', 'manipulation'] as const;
export type ReferenceCategory = typeof REFERENCE_CATEGORIES[number];

export interface ReferenceLabelInput {
  readonly labeler: string;
  readonly category: string;
  readonly validation: { readonly question: boolean; readonly criteria: boolean; readonly referenceAnswer: boolean };
  readonly criteria: readonly { readonly id: string; readonly met: boolean }[];
  readonly flags: readonly ReviewerFlag[];
}

export type ReferenceLabelResult =
  | { readonly status: 'rejected'; readonly error: string }
  | { readonly status: 'labeled' | 'validated'; readonly category: ReferenceCategory; readonly humanOutcome: ExerciseScoringOutcome };

/**
 * One human evaluation of a case with the given criteria. It is rejected when the labeler writes the Reviewer prompt or when the
 * verdicts do not cover each criterion exactly once; it is validated only when question, criteria and reference answer were confirmed.
 */
export function labelReferenceCase(criterionIds: readonly string[], promptAuthors: readonly string[], input: ReferenceLabelInput): ReferenceLabelResult {
  const labeler = input.labeler.trim();
  if (!labeler) return { status: 'rejected', error: 'Indica chi valuta il caso.' };
  if (labeler.length > 120) return { status: 'rejected', error: 'Il nome di chi valuta il caso supera 120 caratteri.' };
  if (promptAuthors.some((author) => author.trim().toLowerCase() === labeler.toLowerCase())) {
    return { status: 'rejected', error: 'Chi scrive il prompt del Reviewer non può valutare i casi di riferimento.' };
  }
  if (!(REFERENCE_CATEGORIES as readonly string[]).includes(input.category)) {
    return { status: 'rejected', error: `Categoria sconosciuta: usa ${REFERENCE_CATEGORIES.join(', ')}.` };
  }
  const given = input.criteria.map(({ id }) => id);
  if (criterionIds.length === 0 || given.length !== criterionIds.length || new Set(given).size !== given.length || !criterionIds.every((id) => given.includes(id))) {
    return { status: 'rejected', error: `Servono i verdetti di ogni criterio, una volta ciascuno: ${criterionIds.join(', ')}.` };
  }
  const criteria = criterionIds.map((id) => ({ id, met: input.criteria.find((entry) => entry.id === id)!.met }));
  const { question, criteria: criteriaChecked, referenceAnswer } = input.validation;
  return {
    status: question && criteriaChecked && referenceAnswer ? 'validated' : 'labeled',
    category: input.category as ReferenceCategory,
    humanOutcome: outcomeOfCriteria(criteria, input.flags),
  };
}

/** The categories a set lacks: a published set covers each of them at least once. */
export function missingReferenceCategories(composition: Readonly<Record<string, number>>): ReferenceCategory[] {
  return REFERENCE_CATEGORIES.filter((category) => (composition[category] ?? 0) < 1);
}

import type { ExerciseAnswer } from '@mentat/contract';
import { criterionQuote, exerciseCodeRefs, type CriterionResult, type ExerciseItem, type ExerciseScoringOutcome } from '@mentat/engine';

type Label = { readonly id: string; readonly text: string };

type ContestationReference =
  | { readonly type: 'open_short'; readonly referenceAnswer: string; readonly rubric: readonly Label[] }
  | { readonly type: 'multiple_choice' | 'true_false'; readonly options: readonly (Label & { readonly correct: boolean })[] }
  | { readonly type: 'matching'; readonly leftItems: readonly (Label & { readonly correctOptionId: string })[]; readonly rightOptions: readonly Label[] }
  | { readonly type: 'completion'; readonly spaces: readonly { readonly id: string; readonly acceptedAnswers: readonly string[]; readonly options?: readonly Label[] }[] };

interface ContestationContext {
  readonly reason: string;
  readonly unrequestedCriterionIds?: readonly string[];
  readonly prompt: string;
  readonly answer: ExerciseAnswer;
  readonly outcome: ExerciseScoringOutcome;
  readonly criteria: readonly (CriterionResult & { readonly quote?: string })[];
  readonly reference: ContestationReference;
  readonly omittedMaterial?: true;
}

export interface ContestationCase {
  readonly item: ExerciseItem;
  readonly answer: ExerciseAnswer;
  readonly verdict: { readonly outcome: ExerciseScoringOutcome; readonly criteria: readonly CriterionResult[]; readonly detail?: unknown };
  readonly reason: string;
  readonly unrequestedCriterionIds?: readonly string[];
}

const label = ({ id, text }: Label): Label => ({ id, text });

function referenceOf(item: ExerciseItem): ContestationReference {
  switch (item.type) {
    case 'open_short':
      return { type: item.type, referenceAnswer: item.referenceAnswer, rubric: item.evaluation.criteria.map(label) };
    case 'multiple_choice':
    case 'true_false':
      return { type: item.type, options: item.options.map(({ id, text, correct }) => ({ id, text, correct })) };
    case 'matching':
      return {
        type: item.type,
        leftItems: item.leftItems.map(({ id, text, correctOptionId }) => ({ id, text, correctOptionId })),
        rightOptions: item.rightOptions.map(label),
      };
    case 'completion':
      return {
        type: item.type,
        spaces: item.spaces.map(({ id, acceptedAnswers, options }) => (options ? { id, acceptedAnswers, options: options.map(label) } : { id, acceptedAnswers })),
      };
  }
}

/** Only the submitted answer, grade, key and doubt. Code, figures, hints and private diagnostic fields stay in the case. */
export function contestationContext(input: ContestationCase): ContestationContext {
  const { item, answer, verdict, reason } = input;
  const context: ContestationContext = {
    reason,
    ...(input.unrequestedCriterionIds ? { unrequestedCriterionIds: input.unrequestedCriterionIds } : {}),
    prompt: item.prompt,
    answer: answer.kind === 'answer' ? { kind: answer.kind, response: answer.response } : { kind: answer.kind },
    outcome: verdict.outcome,
    criteria: verdict.criteria.map(({ id, met }) => {
      const quote = item.type === 'open_short' ? criterionQuote(verdict.detail, id) : null;
      return quote ? { id, met, quote } : { id, met };
    }),
    reference: referenceOf(item),
  };
  return item.artifacts?.length || item.codeExcerpts?.length || exerciseCodeRefs(item).length ? { ...context, omittedMaterial: true } : context;
}

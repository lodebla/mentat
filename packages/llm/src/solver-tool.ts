import { randomInt } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import type { Tool } from '@earendil-works/pi-ai';
import type { LearnerExerciseItem } from '@mentat/contract';
import { countCorrectOptions, type ExerciseItem } from '@mentat/engine';

/** The solver's single answer: what it found, what it assumed and what is missing. It never sees the draft's solution. */
export const SolverFeedbackSchema = Type.Object({
  answer: Type.String(),
  assumptions: Type.Array(Type.String()),
  missingInformation: Type.Array(Type.String()),
  alternatives: Type.Array(Type.String()),
  cannotDetermine: Type.Boolean(),
}, { additionalProperties: false });
export type SolverFeedback = Static<typeof SolverFeedbackSchema>;

export const SOLVER_FEEDBACK_TOOL: Tool = { name: 'submit_solver_feedback', description: 'Submit your independent answer and any ambiguities.', parameters: SolverFeedbackSchema };

export const SOLVER_SYSTEM_PROMPT = 'Solve this exercise independently. Report assumptions, missing information and alternative interpretations. Do not grade a learner.';

function shuffle<T>(values: readonly T[]): T[] {
  const result = [...values];
  for (let i = result.length - 1; i > 0; i--) { const j = randomInt(i + 1); [result[i], result[j]] = [result[j]!, result[i]!]; }
  return result;
}

/** What the solver is shown of an item: the question and its material, never the reference answer, accepted answers or criteria. */
export function solverInput(item: ExerciseItem): unknown {
  const common = { type: item.type, prompt: item.prompt, ...(item.codeExcerpts ? { codeExcerpts: item.codeExcerpts } : {}), ...(item.artifacts ? { artifacts: item.artifacts.map(({ type, goal, source, semanticSummary }) => ({ type, goal, ...(source ? { source } : {}), ...(semanticSummary ? { semanticSummary } : {}) })) } : {}), ...(item.hints ? { hints: item.hints } : {}) };
  if (item.type === 'multiple_choice' || item.type === 'true_false') {
    const options = shuffle(item.options.map(({ id, text, codeRef }) => ({ id, text, ...(codeRef ? { codeRef } : {}) })));
    if (item.type === 'true_false') return { ...common, options };
    const multiple = countCorrectOptions(item) > 1;
    const instruction = 'Seleziona tutte le risposte corrette' satisfies LearnerExerciseItem['instruction'];
    return { ...common, options, multiple, ...(multiple ? { instruction } : {}) };
  }
  if (item.type === 'matching') return { ...common, leftItems: item.leftItems.map(({ id, text }) => ({ id, text })), rightOptions: shuffle(item.rightOptions.map(({ id, text }) => ({ id, text }))) };
  if (item.type === 'completion') return { ...common, spaces: item.spaces.map(({ id, options }) => ({ id, ...(options ? { options: shuffle(options.map(({ id: optionId, text }) => ({ id: optionId, text }))) } : {}) })) };
  return common;
}

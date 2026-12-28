import type { ExerciseItem } from '@mentat/engine';

const DIGIT = /\p{N}/gu;
const VISIBLE_LETTER = /(?!\p{Default_Ignorable_Code_Point})\p{L}/u;

function lexicalKey(text: string): string {
  return text.replace(/\p{Default_Ignorable_Code_Point}|(?!\p{Alphabetic})\p{S}/gu, '').normalize('NFKC').replace(/[^\p{L}\p{N}]/gu, '').toUpperCase();
}

function sameRubric(left: readonly { readonly text: string }[], right: readonly { readonly text: string }[]): boolean {
  if (left.length !== right.length) return false;
  const leftKey = left.map(({ text }) => lexicalKey(text).replace(DIGIT, '')).sort();
  const rightKey = right.map(({ text }) => lexicalKey(text).replace(DIGIT, '')).sort();
  return leftKey.every((key, index) => key === rightKey[index]);
}

/** Checks the evidence for each request in the final prompt, not whether that passage implies the criterion. */
export function verifiesCriterionRepair(
  original: ExerciseItem, replacement: ExerciseItem,
  requests: readonly { readonly criterionId: string; readonly quote: string }[],
): boolean {
  if (original.type !== 'open_short' || replacement.type !== 'open_short') return false;
  if (original.itemId === replacement.itemId || original.memoryMeasurement !== replacement.memoryMeasurement) return false;
  const before = lexicalKey(original.prompt);
  const after = lexicalKey(replacement.prompt);
  if (before === after) return false;

  const criteria = replacement.evaluation.criteria;
  if (requests.length !== criteria.length) return false;
  const pending = new Set(criteria.map(({ id }) => id));
  for (const { criterionId, quote } of requests) {
    if (!pending.delete(criterionId)) return false;
    if (!VISIBLE_LETTER.test(quote) || !replacement.prompt.includes(quote)) return false;
  }

  const onlyNumbersChanged = before.replace(DIGIT, '') === after.replace(DIGIT, '');
  return !onlyNumbersChanged || !sameRubric(original.evaluation.criteria, criteria);
}

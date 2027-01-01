/** Check before deduplication: repeating a group of digits can itself form a phone number. */
export function hasPrivateNumber(text: string): boolean {
  return /\p{Nd}{5}|(?:\p{Nd}[\s()./'’-]*){8}\p{Nd}/u.test(text);
}

export function opaqueSearchToken(word: string): boolean {
  return word.length >= 8 && /\p{L}/u.test(word) && (word.match(/\p{N}/gu)?.length ?? 0) >= 3;
}

/** A learner edits this list before enabling search. No terms are inferred from the chat or the Notebook. */
export function approvedWords(input: string): string | null {
  const clean = input.trim().toLowerCase();
  if (clean.length < 2 || clean.length > 960 || !/\p{L}/u.test(clean) || hasPrivateNumber(clean)) return null;
  const words = [...new Set(clean.split(/\s+/))];
  if (words.length > 96 || words.some((word) => word.length > 24 || opaqueSearchToken(word)
    || !/^(?:[\p{L}\p{M}\p{N}]+(?:[-'’/][\p{L}\p{M}\p{N}]+)*|[cf]#|c\+\+|\d{1,3}\.\d{1,3})$/u.test(word))) return null;
  const distinct = words.join(' ');
  return distinct.length >= 2 ? distinct : null;
}

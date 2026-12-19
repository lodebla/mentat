export type LabValue = number | boolean | string;
export const MAX_LAB_VALUES = 16;

export function validName(key: unknown): key is string {
  return typeof key === 'string' && key !== 'constructor' && key !== 'prototype' && /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(key);
}

/** Both labels and summaries reach a later Tutor turn. Neither channel accepts a page or encoded image. */
export function plainLabText(text: string): boolean {
  return text.isWellFormed() && !/(?:<\/?[a-z!][^>]*>|data\s*:\s*image\s*\/|!\[[^\]]*\]\s*\(|\0)/i.test(text);
}

export function validValue(value: unknown): value is LabValue {
  if (typeof value === 'string') return value.length <= 160 && !/[\p{Cc}]/u.test(value) && plainLabText(value);
  return typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value));
}

export function validLabState(values: unknown): values is Record<string, LabValue> {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return false;
  const keys = Object.keys(values);
  return keys.length > 0 && keys.length <= MAX_LAB_VALUES && keys.every((key) => validName(key) && validValue((values as Record<string, unknown>)[key]));
}

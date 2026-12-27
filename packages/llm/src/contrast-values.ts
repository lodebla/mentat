import type { ContrastExample } from '@mentat/contract';

const token = /\d+(?:[.,]\d+)?|[\p{L}\p{M}\p{N}]+|[\p{Sm}\p{Sc}*/^%()-]/gu;

function decimal(raw: string): string {
  if (/^[1-9]\d{0,2}\.\d{3}$/.test(raw)) return raw.replace('.', '');
  const [whole = '', fraction = ''] = raw.split(/[.,]/);
  const digits = fraction.replace(/0+$/, '');
  return whole.replace(/^0+(?=\d)/, '') + (digits ? `.${digits}` : '');
}

function words(text: string): string {
  if (!text.isWellFormed() || text.includes('\0')) return '';
  const normalized = text.normalize('NFC').replace(/[\uff01-\uff5e]/gu, (ch) => ch.normalize('NFKC'))
    .toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, '')
    .replace(/[−–]/gu, '-').replaceAll('<=', '≤').replaceAll('>=', '≥').replaceAll('!=', '≠')
    .replace(/(?<=\d)[\s'’]+(?=\d{3}(?!\d))/gu, '');
  if (!/[\p{L}\p{N}]/u.test(normalized)) return '';
  const tokens = normalized.match(token) ?? [];
  for (const [i, part] of tokens.entries()) {
    if (/^\d/.test(part)) tokens[i] = decimal(part);
  }
  if ((tokens[0] === '-' && tokens[1] === '0') || (tokens[0] === '+' && /^\d/.test(tokens[1] ?? ''))) tokens.shift();
  return ` ${tokens.join(' ')} `;
}

export function validContrast({ situation, claim, caseA, caseB, rule }: Omit<ContrastExample, 'counterexample'>): boolean {
  const a = words(caseA);
  const b = words(caseB);
  if (!a || !b || a === b) return false;
  const hidden = words(rule);
  return !!hidden && [a, b, words(situation), words(claim)].every((text) =>
    text && !text.includes(hidden) && !/ caso [ab] (?:non )?è il controesempio /u.test(text));
}

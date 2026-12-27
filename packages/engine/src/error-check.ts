import { reportedSwap } from './reported-swap';

type ReasoningStep = 'principle' | 'procedure' | 'execution';
export type ErrorCheck = ReasoningStep | 'digits' | 'roles' | 'completion' | 'unknown';
export type ErrorCheckProposal =
  | { readonly kind: 'unknown' }
  | { readonly kind: ReasoningStep | 'comparison'; readonly criterionId: string; readonly basis: string; readonly step: string };

const CONTENT = /[\p{L}\p{N}]/u;
const SEPARATOR = /^(?:->|=>|[,;=→⇒⟶⟹，；。、،؛＝]|\.(?=\s))/u;

/** Checks the evidence for a suggested focus, not the truth of a claim or why the learner made it. */
export function resolveErrorCheck(
  answer: string,
  criteria: readonly { readonly id: string; readonly met: boolean }[],
  proposal: ErrorCheckProposal,
): ErrorCheck {
  if (proposal.kind === 'unknown') return 'unknown';
  if (!criteria.some(({ id, met }) => id === proposal.criterionId && !met)) return 'unknown';
  const basis = proposal.basis.normalize('NFC').trim();
  const step = proposal.step.normalize('NFC').trim();
  if (!CONTENT.test(basis) || !CONTENT.test(step) || basis.toLowerCase() === step.toLowerCase()) return 'unknown';
  const text = answer.normalize('NFC');
  if (proposal.kind === 'comparison') return reportedSwap(text.trim(), basis, step) ?? 'unknown';
  for (let at = text.indexOf(basis); at >= 0; at = text.indexOf(basis, at + 1)) {
    if (!startsClause(text, at)) continue;
    const gap = skipSpace(text, at + basis.length);
    const separator = SEPARATOR.exec(text.slice(gap, gap + 2));
    if (!separator || splitsNumber(text, gap)) continue;
    const next = skipSpace(text, gap + separator[0].length);
    if (!text.startsWith(step, next)) continue;
    if (endsStep(text, next + step.length)) return proposal.kind;
  }
  return 'unknown';
}

function skipSpace(text: string, at: number): number {
  while (at < text.length && /\s/u.test(text[at]!)) at++;
  return at;
}

function splitsNumber(text: string, at: number): boolean {
  return /[,:，：،]/u.test(text[at]!)
    && /\p{N}$/u.test(text.slice(Math.max(0, at - 2), at))
    && /^\p{N}/u.test(text.slice(at + 1, at + 3));
}

function startsClause(text: string, at: number): boolean {
  while (at > 0 && /[^\S\n]/u.test(text[at - 1]!)) at--;
  if (at > 1 && splitsNumber(text, at - 1)) return false;
  return at === 0 || /[\n,;:(«“，；：。、،؛]/u.test(text[at - 1]!) || (text[at - 1] === '.' && /\s/u.test(text[at]!));
}

function endsStep(text: string, end: number): boolean {
  if (end === text.length) return true;
  const next = skipSpace(text, end);
  if (next > end) return next === text.length || !/[\p{Sm}\p{Sc}%‰°*\/·^-]/u.test(text[next]!);
  if (/[.,:]/u.test(text[end]!)) return end + 1 === text.length || /\s/u.test(text[end + 1]!);
  return /[;)»”。，；：、،؛]/u.test(text[end]!) && !splitsNumber(text, end);
}

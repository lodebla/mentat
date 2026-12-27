const quantity = /^(\d+)(?:\s+(\p{L}+))?$/u;

export function reportedSwap(answer: string, basis: string, step: string): 'digits' | 'roles' | undefined {
  if (/[«»“”"`]/u.test(answer)) return;
  const sentence = answer.split(/(?<=[.!?;])\s+/u).at(-1)!;
  const link = /(?<=[\s,])(?:quindi|perciò|dunque|pertanto)\s+/iu.exec(sentence);
  if (!link || /\b(?:non|se|senza|ma)\b/iu.test(sentence)) return;

  const first = sentence.slice(0, link.index).trimEnd().replace(/,$/u, '').trimEnd();
  const report = sentence.slice(link.index).replace(/\.$/u, '');
  const statement = report.slice(link[0].length);
  const last = statement.replace(/^(?:scrivo|riporto|indico)\s+(?:che\s+)?/iu, '');
  const quote = sentence.endsWith('.') && sentence.endsWith(step) ? step.replace(/\.$/u, '') : step;
  const whole = quote === report || quote === statement || quote === last;

  const result = first.replace(/^[\d√()+*/×÷.\s−-]+=\s*/u, '');
  if (basis !== first && basis !== result) return;
  const from = quantity.exec(result);
  if (!from) {
    if (whole && result === first && exchangedRoles(first, last)) return 'roles';
    return;
  }
  const value = last === statement ? last : last.replace(/(?<!\s)\s+(?:nel|nella|sul|sulla)\s+\p{L}+$/iu, '');
  if (!whole && quote !== value) return;
  const to = quantity.exec(value);
  if (!to) return;
  const addsUnitToCalculation = first !== result && !from[2];
  if (from[2] !== to[2] && !addsUnitToCalculation) return;
  if (exchangedDigits(from[1]!, to[1]!)) return 'digits';
}

function exchangedDigits(from: string, to: string): boolean {
  if (from.length !== to.length) return false;
  let first = -1;
  let second = -1;
  for (let i = 0; i < from.length; i++) {
    if (from[i] === to[i]) continue;
    if (first < 0) first = i;
    else if (second < 0) second = i;
    else return false;
  }
  return second >= 0 && from[first] === to[second] && from[second] === to[first];
}

function exchangedRoles(first: string, last: string): boolean {
  const relation = /^(\p{L}[\p{L}\d]*) (precede|segue|supera|è (?:più|meno) \p{L}+ di) (\p{L}[\p{L}\d]*)$/iu;
  const match = relation.exec(first.replace(/\s+/gu, ' '));
  if (!match) return false;
  const [, subject, order, object] = match;
  return subject!.toLowerCase() !== object!.toLowerCase() && last.replace(/\s+/gu, ' ') === `${object} ${order} ${subject}`;
}

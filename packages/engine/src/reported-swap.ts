const quantity = /^(\d+)(?:\s+(\p{L}+))?$/u;
const qualifier = /\b(?:non|se|senza|ma)\b/iu;

export function reportedSwap(answer: string, basis: string, step: string): 'digits' | 'roles' | undefined {
  if (/[«»“”"`]/u.test(answer)) return;
  const sentence = answer.split(/(?<=[.!?])\s+/u).at(-1)!;
  const clauses = sentence.split(/;\s*/u);
  const tail = clauses.at(-1)!;
  const link = /(?:^|(?<=[\s,]))(?:quindi|perciò|dunque|pertanto)\s+/iu.exec(tail);
  if (!link) return;

  const first = link.index === 0 ? clauses.at(-2)?.trim() : tail.slice(0, link.index).trimEnd().replace(/,$/u, '').trimEnd();
  const report = tail.slice(link.index).replace(/\.$/u, '');
  if (!first || qualifier.test(first)) return;
  const statement = report.slice(link[0].length);
  const last = statement.replace(/^(?:scrivo|riporto|indico)\s+(?:che\s+)?/iu, '');
  const claim = last.split(' e ', 1)[0]!;
  if (qualifier.test(claim)) return;
  const quote = sentence.endsWith('.') && sentence.endsWith(step) ? step.replace(/\.$/u, '') : step;
  const whole = quote === report || quote === statement || quote === last;

  const result = first.replace(/^[\d√()+*/×÷.\s−-]+=\s*/u, '');
  const value = last === statement ? last : last.replace(/(?<!\s)\s+(?:nel|nella|sul|sulla)\s+\p{L}+$/iu, '');
  const from = quantity.exec(result);
  const to = quantity.exec(value);
  if (!from || !to) {
    if (result !== first) return;
    if (first !== basis) {
      if (!first.endsWith(` ${basis}`)) return;
      const context = first.slice(0, -basis.length).trimEnd();
      if (!/^(?:a|in|nel|nella|sul|sulla) [\p{L}'’ ]+$/iu.test(context) || /\b(?:di|del|della|dei|che)$/iu.test(context)) return;
    }
    const quotesClaim = quote === claim || (statement === last && quote === link[0] + claim);
    if ((whole || quotesClaim) && exchangedRoles(basis, claim)) return 'roles';
    if (whole && recordedMeasure(first, basis, statement)) return 'digits';
    return;
  }
  if (basis !== first && basis !== result) return;
  if (!whole && quote !== value) return;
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

function recordedMeasure(first: string, basis: string, statement: string): boolean {
  const reading = (first === basis ? quantity.exec(basis) : null)
    ?? /^(?:[\p{L}'’ ]+ )?(?:leggo|letto|segna|segnato|indica|indicato|misura|misurato|percorso|vale|risulta) (\d+) (\p{L}+)(?: [\p{L}'’ ]+)?$/iu.exec(basis);
  if (!reading) return false;
  const record = /^(?:(?:nel|nella|sul|sulla) [\p{L}'’ ]+ )?(?:annoto|registro|trascrivo|scrivo|indico|riporto|dichiaro) (\d+) (\p{L}+)$/iu.exec(statement);
  return !!record && reading[2] === record[2] && exchangedDigits(reading[1]!, record[1]!);
}

function exchangedRoles(first: string, last: string): boolean {
  const relation = /^(\p{L}[\p{L}\d'’ ]*) (precede|segue|supera|è (?:più|meno) \p{L}+ di) (\p{L}[\p{L}\d'’ ]*)$/iu;
  const match = relation.exec(last.replace(/\s+/gu, ' '));
  if (!match) return false;
  const [, subject, order, object] = match;
  return subject!.toLowerCase() !== object!.toLowerCase() && first.replace(/\s+/gu, ' ') === `${object} ${order} ${subject}`;
}

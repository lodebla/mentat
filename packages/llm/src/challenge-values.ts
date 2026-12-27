type Task = { readonly situation: string; readonly decision: string };

function terms(text: string): Set<string> {
  const plain = text.normalize('NFKD').replace(/\p{M}|\p{Default_Ignorable_Code_Point}/gu, '').toLowerCase();
  return new Set(plain.match(/\p{L}+/gu));
}

function addsTerms(field: ReadonlySet<string>, reference: ReadonlySet<string>): boolean {
  let shared = 0;
  for (const word of field) if (reference.has(word)) shared++;
  // Require a third of the terms to change. Padding a complete phrase is not a new task.
  return shared * 3 <= field.size * 2 && !(reference.size >= 3 && shared === reference.size);
}

export function differentTask(candidate: Task, source: string, previous: readonly Task[]): boolean {
  const setting = terms(candidate.situation);
  const decision = terms(candidate.decision);
  if (!setting.size || !decision.size) return false;
  function distinct(text: string) {
    const reference = terms(text);
    return addsTerms(setting, reference) && addsTerms(decision, reference);
  }
  return source.split(/(?:[!?;\n]|(?<!\d)[.:]|[.:](?!\d))+/u).every(distinct)
    && previous.every(task => distinct(task.situation) && distinct(task.decision));
}

function searchable(text: string): string {
  return text.toLowerCase().normalize('NFC').replace(/ς/g, 'σ').replace(/[’‘]/g, "'").replace(/\s+/gu, ' ').trim();
}

export function matchingGoals<T extends { readonly statement: string }>(goals: readonly T[], query: string): readonly T[] {
  const phrase = searchable(query);
  return phrase ? goals.filter((goal) => searchable(goal.statement).includes(phrase)) : goals;
}

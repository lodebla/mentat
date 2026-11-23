type NextNodeCandidate = {
  readonly conceptId: string;
  readonly recommendation?: 'standard' | 'relaxed' | null | undefined;
  readonly progress?: 'unseen' | 'learning' | 'learned' | undefined;
};

/** An already open node is not necessarily recommended; finished nodes remain reachable from the map. */
export function recommendedNextNodes(currentNodeId: string, candidates: readonly NextNodeCandidate[]) {
  return candidates.filter((node) => node.conceptId !== currentNodeId && node.recommendation && node.progress !== 'learned')
    .map(({ conceptId }) => ({ conceptId, access: 'recommendation' as const }));
}

/** Recognize direct chat commands, not a mention, quotation, negation, or a request for another exercise. */
export function isExplicitNextNodeRequest(text: string): boolean {
  const request = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return /^(?:per favore[,:]? )?(?:prossimo nodo|nodo successivo|(?:passiamo|andiamo|vai) (?:al (?:prossimo nodo|nodo successivo)|avanti)|(?:voglio|vorrei|posso) (?:passare (?:al (?:prossimo nodo|nodo successivo)|a un altro nodo)|(?:proseguire|andare avanti))|cambiamo nodo)(?:,? per favore)?[.!?]*$/u.test(request);
}

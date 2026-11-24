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

/** Only explicit changes of node bypass the Tutor; generic requests to continue can mean the current activity. */
export function isExplicitNextNodeRequest(text: string): boolean {
  const request = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return /^(?:per favore[,:]? )?(?:prossimo nodo|nodo successivo|(?:passiamo|andiamo|vai|(?:voglio|vorrei|posso) (?:passare|proseguire|andare)) (?:al (?:prossimo nodo|nodo successivo)|a un altro nodo)|cambiamo nodo)(?:,? per favore)?[.!?]*$/u.test(request);
}

/**
 * T21: the requests the code takes on the learner's own words, without the Tutor. Changing node holds in any session; in a review the
 * learner may also ask to study (Q9): both lead to the same choice of node and session switch, and leave the remaining reviews open.
 */
export function isExplicitSessionChangeRequest(text: string, kind: 'study' | 'review'): boolean {
  if (isExplicitNextNodeRequest(text)) return true;
  if (kind !== 'review') return false;
  const request = text.trim().toLowerCase().replace(/\s+/g, ' ');
  return /^(?:per favore[,:]? )?(?:(?:voglio|vorrei|posso) (?:tornare a )?studiare(?: quest[oa] (?:nodo|argomento|concetto))?|studiamo quest[oa] (?:nodo|argomento|concetto)|passiamo allo studio(?: di quest[oa] (?:nodo|argomento|concetto))?)(?:,? per favore)?[.!?]*$/u.test(request);
}

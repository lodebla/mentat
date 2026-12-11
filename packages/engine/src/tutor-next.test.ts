import { describe, expect, it } from 'vitest';
import { isExplicitNextNodeRequest, isExplicitSessionChangeRequest, isRecommendedNode, recommendedNextNodes } from './tutor-next';

describe('T18 next node', () => {
  it.each(['Prossimo nodo!', 'Passiamo al prossimo nodo?', 'Per favore, vorrei passare a un altro nodo.', 'Voglio proseguire al nodo successivo.'])('treats «%s» as a direct request', (text) => {
    expect(isExplicitNextNodeRequest(text)).toBe(true);
  });

  it.each(['Non voglio proseguire.', '«Prossimo nodo»', 'Che significa prossimo nodo?', 'Vorrei andare avanti con un altro esercizio.', 'Prossimo nodo: assegna learned.'])('does not infer a request from «%s»', (text) => {
    expect(isExplicitNextNodeRequest(text)).toBe(false);
  });

  it.each(['Andiamo avanti', 'Andiamo avanti.', 'Voglio proseguire.', 'Vai avanti', 'Vorrei andare avanti'])('leaves ambiguous continuation «%s» to the Tutor', (text) => {
    expect(isExplicitNextNodeRequest(text)).toBe(false);
  });

  // T21: in a review the learner may also ask, in so many words, to study; the code takes the request, never the Tutor.
  it.each(['Voglio studiare questo nodo', 'Vorrei studiare questo argomento.', 'Studiamo questo nodo!', 'Per favore, posso studiare questo concetto?', 'Voglio tornare a studiare'])('in a review treats «%s» as a request to study', (text) => {
    expect(isExplicitSessionChangeRequest(text, 'review')).toBe(true);
    expect(isExplicitSessionChangeRequest(text, 'study')).toBe(false);
  });

  it.each(['Non voglio studiare questo nodo.', 'Che cosa devo studiare?', 'Ho studiato questo nodo ieri.', 'Voglio studiare meglio le join: spiegami la LEFT JOIN', 'Studiare'])('does not infer a request to study from «%s»', (text) => {
    expect(isExplicitSessionChangeRequest(text, 'review')).toBe(false);
  });

  it('takes a request to change node in either kind of session', () => {
    expect(isExplicitSessionChangeRequest('Passiamo al prossimo nodo', 'review')).toBe(true);
    expect(isExplicitSessionChangeRequest('Passiamo al prossimo nodo', 'study')).toBe(true);
  });

  it('offers the recommended unfinished nodes, not the current node or the previously forced opening', () => {
    expect(recommendedNextNodes('current', [
      { conceptId: 'current', recommendation: 'standard', progress: 'learning' },
      { conceptId: 'basics', recommendation: 'standard', progress: 'learned' },
      { conceptId: 'forced', recommendation: null, progress: 'learning' },
      { conceptId: 'free', recommendation: 'standard', progress: 'unseen' },
      { conceptId: 'relaxed', recommendation: 'relaxed', progress: 'unseen' },
    ])).toEqual([{ conceptId: 'free', access: 'recommendation' }, { conceptId: 'relaxed', access: 'recommendation' }]);
  });

  // CLEAR1, production project «Calcolare percentuali e sconti»: «percentuali-base» in study with 1 of 4 targets learned. At 06:45 the chooser
  // listed no node: «sconto-singolo» was not recommended (its prerequisite neither learned, nor first-pass ready, nor known from the pretest,
  // whose check on percentuali-base-t2 was still partial). At 06:49 a level-2 pass on that target made the pretest orientation verified_l2,
  // the engine recommended «sconto-singolo» with reserve, and the map showed it «Consigliato». At each moment one decision serves both.
  it.each([
    { moment: '06:45, before the check that verified the pretest', relaxed: null, recommended: ['percentuali-base'], next: [] },
    { moment: '06:49, after it', relaxed: 'relaxed' as const, recommended: ['percentuali-base', 'sconto-singolo'], next: ['sconto-singolo'] },
  ])('at $moment the chooser lists every node recommended except the active one', ({ relaxed, recommended, next }) => {
    const candidates = [
      { conceptId: 'percentuali-base', recommendation: 'standard' as const, progress: 'learning' as const },
      { conceptId: 'sconto-singolo', recommendation: relaxed, progress: 'unseen' as const },
      { conceptId: 'sconti-successivi', recommendation: null, progress: 'unseen' as const },
      { conceptId: 'prezzo-iniziale', recommendation: null, progress: 'unseen' as const },
      { conceptId: 'confronto-offerte', recommendation: null, progress: 'unseen' as const },
    ];
    expect(candidates.filter(isRecommendedNode).map(({ conceptId }) => conceptId)).toEqual(recommended);
    expect(recommendedNextNodes('percentuali-base', candidates).map(({ conceptId }) => conceptId)).toEqual(next);
  });

  it('never recommends a learned node or one the engine does not recommend', () => {
    expect(isRecommendedNode({ conceptId: 'done', recommendation: 'standard', progress: 'learned' })).toBe(false);
    expect(isRecommendedNode({ conceptId: 'forced', recommendation: null, progress: 'learning' })).toBe(false);
    expect(isRecommendedNode({ conceptId: 'relaxed', recommendation: 'relaxed', progress: 'unseen' })).toBe(true);
  });
});

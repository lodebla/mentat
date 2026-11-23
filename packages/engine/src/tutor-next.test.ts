import { describe, expect, it } from 'vitest';
import { isExplicitNextNodeRequest, recommendedNextNodes } from './tutor-next';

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

  it('offers the recommended unfinished nodes, not the current node or the previously forced opening', () => {
    expect(recommendedNextNodes('current', [
      { conceptId: 'current', recommendation: 'standard', progress: 'learning' },
      { conceptId: 'basics', recommendation: 'standard', progress: 'learned' },
      { conceptId: 'forced', recommendation: null, progress: 'learning' },
      { conceptId: 'free', recommendation: 'standard', progress: 'unseen' },
      { conceptId: 'relaxed', recommendation: 'relaxed', progress: 'unseen' },
    ])).toEqual([{ conceptId: 'free', access: 'recommendation' }, { conceptId: 'relaxed', access: 'recommendation' }]);
  });
});

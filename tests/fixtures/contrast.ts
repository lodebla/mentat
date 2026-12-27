import type { ContrastExample } from '../../packages/contract/src/index';

export const contrastAnswer = {
  name: 'explain',
  args: {
    conceptId: 'a',
    example: {
      situation: 'Due repliche hanno ricevuto la stessa scrittura. Non ci sono altre modifiche.',
      claim: 'Una lettura locale restituisce il nuovo valore.',
      caseA: 'La replica ha applicato la scrittura.',
      caseB: 'La scrittura è ancora in coda.',
      counterexample: 'B',
      rule: 'Conta l’applicazione della scrittura. Finché resta in coda, la replica mostra ancora il vecchio valore.',
    } satisfies ContrastExample,
  },
};

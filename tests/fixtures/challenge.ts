export const challengeSource = 'Nel negozio, la media non indica il valore massimo. Due consegne sono durate undici e tredici minuti. Quale consegna ha superato i dodici minuti?';

export const challengeAnswer = {
  name: 'explain',
  args: {
    conceptId: 'a',
    prerequisites: ['la media non indica il valore massimo'],
    example: {
      situation: 'Assistenza telefonica in biblioteca',
      facts: 'Oggi due persone hanno atteso in media otto minuti. Non conosci le singole attese.',
      decision: 'Puoi annunciare che oggi tutti hanno ricevuto aiuto entro dieci minuti?',
      solution: 'No. Attese di quattro e dodici minuti danno la stessa media di otto, ma una supera dieci.',
      connection: 'La media riassume le attese. Per garantire un limite a tutti conta invece l’attesa più lunga.',
      limit: 'Se il registro indicasse nove minuti come attesa massima, potresti confermare l’annuncio.',
    },
  },
};

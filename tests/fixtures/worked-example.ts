export const workedAnswer = {
  name: 'explain',
  args: {
    conceptId: 'a',
    example: {
      task: 'La replica parte con 12 secondi di ritardo. Quanto manca alla sincronizzazione?',
      variable: 'Secondi trascorsi',
      worked: { given: '3', step: 'Il ritardo diminuisce ogni secondo. Sottrai 3 da 12.', result: 'Restano 9 secondi.' },
      completion: { given: '5', step: 'Il tempo trascorso riduce il ritardo. Sottrai 5 da 12.', result: 'Mancano ancora 7 secondi.' },
      independent: { given: '8', step: 'Togli gli 8 secondi già passati dai 12 iniziali.', result: 'La replica sarà pronta fra 4 secondi.' },
    },
  },
};

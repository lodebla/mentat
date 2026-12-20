import type { CodingPlan } from '../../packages/contract/src/index';

export const doublePlan: CodingPlan = {
  type: 'coding', objective: 'Raddoppia un numero senza modificarne il segno.', entry: 'main.js',
  files: [{ path: 'main.js', content: 'module.exports = n => n;\nconsole.log(module.exports(3));' }],
  stages: [
    { task: 'Prova un numero positivo.', hint: 'Usa una somma.', tests: [{ name: 'Positivo', source: 'assert(entry(3) === 6, "3 deve dare 6");' }] },
    { task: 'Gestisci i numeri negativi.', hint: 'Mantieni il segno.', tests: [{ name: 'Negativo', source: 'assert(entry(-2) === -4, "-2 deve dare -4");' }] },
  ],
};

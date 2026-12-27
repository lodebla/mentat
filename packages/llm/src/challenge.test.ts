import { expect, it } from 'vitest';
import { challengeAnswer, challengeSource } from '../../../tests/fixtures/challenge';
import { challengeTurn } from './challenge';
import { contrastTurn } from './contrast';
import { structuralArguments } from './tutor-trace';

const context = { conceptId: 'a', source: challengeSource, request: 'Applica il principio' };
const { args } = challengeAnswer;
const { situation, facts, decision, solution, connection, limit } = args.example;
const previous = { situation: 'Punto di soccorso 17', decision: 'Quale turno richiede una seconda squadra?' };
const turn = challengeTurn(context, [previous]);

it('lascia il caso nuovo fuori dalla valutazione e i riferimenti precedenti fuori dal modello', () => {
  const parsed = turn.registry.parse('explain', args);
  expect(parsed.args).toBeDefined();
  const reply = turn.deliver(parsed.args);
  expect(reply).toEqual({ conceptId: 'a', intent: 'challenge', presentation: { message: situation }, example: args.example });
  expect(turn.context).toEqual(context);
  const trace = JSON.stringify(structuralArguments(parsed.args));
  for (const text of [situation, facts, decision, solution, connection, limit, ...args.prerequisites]) expect(trace).not.toContain(text);
  expect(contrastTurn(context).registry.parse('explain', args).args).toBeUndefined();
  for (const name of ['ask', 'exercise', 'read_history', 'next']) expect(turn.registry.parse(name, args).call.kind).toBe('unknown');
  for (const extra of [{ targetIds: ['a1'] }, { previousAnswer: 'correct' }, { presentation: { message: solution } }]) {
    expect(turn.registry.parse('explain', { ...args, ...extra }).args).toBeUndefined();
  }
});

it.each([
  [], ['varianza campionaria'], ['il valore massimo', 'la deviazione standard'], ['la media', 'la media'], ['ia non indica'],
  ['la media non ind'], ['il'], ['   '], ['la media non indica il valore massimo. Quale consegna', 'consegna', 'superato', 'minuti'],
].map(prerequisites => ({ prerequisites })))('richiede basi verificabili nella fonte %#', ({ prerequisites }) => {
  expect(turn.registry.parse('explain', { ...args, prerequisites }).args).toBeUndefined();
});

it.each([
  { situation: 'Punto di soccorso 7' }, { situation: ' \u200bPÙNTO DI SOCCORSO ８９ ' }, { situation: '3 × 2' },
  { decision: previous.decision }, { decision: 'Secondo te, quale turno richiede una seconda squadra?' },
  { decision: 'Quale consegna ha superato i 15 minuti?' }, { decision: 'Ha superato i 25 minuti quale consegna?' },
  { decision: 'Quale consegna ha su\u200bperato i trenta minuti?' }, { decision: situation }, { facts: decision },
  { decision: limit.toUpperCase() }, { facts: `${facts} ${connection}` }, { situation: `${situation}: ${solution}` },
  { facts: `${facts} ${solution.slice(0, 9)}`, decision: `${solution.slice(9)} ${decision}` },
  { connection: solution }, { solution: '\u3164' }, { facts: '\ud800x' }, { limit: 'x\u0000' }, { correct: true },
])('scarta copie, anticipazioni e riscontri inutilizzabili %#', (patch) => {
  expect(turn.registry.parse('explain', { ...args, example: { ...args.example, ...patch } }).args).toBeUndefined();
});

it('ammette una decisione nuova anche se il lessico ricorre in frasi diverse della fonte', () => {
  const source = `${challengeSource} La squadra arriva in ritardo. Il limite è scritto. Chi deve chiedere aiuto?`;
  const next = challengeTurn({ ...context, source }, [previous]);
  const example = { ...args.example, situation: 'Squadra di assistenza', decision: 'Chi deve certificare il limite di attesa?' };
  expect(next.registry.parse('explain', { ...args, example }).args).toBeDefined();
});

it.each([['1.5', '2.5'], ['12:10', '13:20']])('non spezza la domanda sui numeri (%s → %s)', (from, to) => {
  const source = `${challengeSource} Supera ${from} secondi?`;
  const next = challengeTurn({ ...context, source }, []);
  const example = { ...args.example, decision: `Supera ${to} secondi?` };
  expect(next.registry.parse('explain', { ...args, example }).args).toBeUndefined();
});

it('non accetta come parola intera un frammento di un identificatore con lettere fuori dal piano base', () => {
  const source = 'La variabile 𝑥media non indica il valore massimo. Il minimo𝑥 è noto.';
  const next = challengeTurn({ ...context, source }, []);
  for (const quote of ['media non indica il valore massimo', 'Il minimo']) {
    expect(next.registry.parse('explain', { ...args, prerequisites: [quote] }).args).toBeUndefined();
  }
});

it('ammette come base anche una formula intera senza lettere, non un simbolo isolato', () => {
  const source = '□ + △ = △ + □';
  const next = challengeTurn({ ...context, source }, []);
  const example = {
    situation: 'Ordini in un magazzino', facts: 'Disponi di due pacchi da aggiungere a una bilancia.',
    decision: 'Per il peso totale importa quale pacco metti per primo?',
    solution: 'No. Sommando i pesi nei due ordini ottieni lo stesso totale.',
    connection: 'Puoi scambiare gli addendi senza cambiare la somma.',
    limit: 'Se dovessi sottrarre un peso invece di aggiungerlo, scambiare i due numeri potrebbe cambiare il risultato.',
  };
  expect(next.registry.parse('explain', { ...args, example, prerequisites: [source] }).args).toBeDefined();
  expect(next.registry.parse('explain', { ...args, example, prerequisites: ['□ + △'] }).args).toBeUndefined();
});

it('non confonde la fine di una parola con una risposta ma controlla anche le occorrenze successive', () => {
  const short = { ...args.example, solution: 'No. Una persona ha atteso dodici minuti.' };
  const statement = 'Il servizio è diurno. Una persona ha atteso dodici minuti.';
  const parse = (facts: string) => turn.registry.parse('explain', { ...args, example: { ...short, facts } }).args;
  expect(parse(statement)).toBeDefined();
  expect(parse(`${statement} No, una persona ha atteso dodici minuti.`)).toBeUndefined();
});

import { expect, it } from 'vitest';
import { contrastAnswer } from '../../../tests/fixtures/contrast';
import { workedAnswer } from '../../../tests/fixtures/worked-example';
import { contrastTurn } from './contrast';
import { structuralArguments } from './tutor-trace';
import { workedExampleTurn } from './worked-example';

const context = { conceptId: 'a', source: 'Quando si può leggere la scrittura?', request: 'Confronta due casi' };
const turn = contrastTurn(context);
const { args } = contrastAnswer;
const { situation, rule, caseA, caseB } = args.example;

it.each(['A', 'B'])('tiene il controesempio %s e la spiegazione fuori dalla chat e dalle tracce', (counterexample) => {
  const example = { ...args.example, counterexample };
  const parsed = turn.registry.parse('explain', { ...args, example });
  expect(parsed.args).toBeDefined();
  const reply = turn.deliver(parsed.args);
  expect(reply.presentation).toEqual({ message: situation });
  expect(reply.example).toEqual(example);
  expect(reply).not.toHaveProperty('targetIds');
  expect(reply).not.toHaveProperty('previousAnswer');
  const trace = JSON.stringify(structuralArguments(parsed.args));
  for (const text of [caseA, caseB, rule, 'counterexample']) expect(trace).not.toContain(text);
});

it('separa confronto, esempio svolto e valutazione', () => {
  expect(workedExampleTurn(context).registry.parse('explain', args).args).toBeUndefined();
  expect(turn.registry.parse('explain', workedAnswer.args).args).toBeUndefined();
  for (const name of ['ask', 'exercise', 'read_history']) expect(turn.registry.parse(name, args).call.kind).toBe('unknown');
  for (const extra of [{ targetIds: ['a1'] }, { previousAnswer: 'correct' }, { presentation: { message: rule } }]) {
    expect(turn.registry.parse('explain', { ...args, ...extra }).call).toMatchObject({ argumentError: expect.any(String) });
  }
});

it.each([
  { situation: situation + ' Il caso B è il controesempio.' }, { claim: 'Il caso A non è il controesempio.' },
  { caseA: caseA + ' Il caso A è il controesempio.', counterexample: 'A' }, { caseB: caseB + ' Il caso B è il controesempio.' },
  { caseA: '1.000 ms', caseB: '1000 ms' }, { caseA: '1 000 ms', caseB: '1000 ms' },
  { rule: '\u3164' }, { claim: '\u3164.' }, { caseA: '\u3164', caseB: 'Caso visibile' }, { situation: '\u200b\u3164' },
  { caseA: caseB }, { caseB: ` ${caseA.toUpperCase()}!` }, { caseA: '01', caseB: '1,0' }, { caseA: '−0', caseB: '0' },
  { caseA: 'x ≤ 5', caseB: 'x <= 5' }, { caseA: '０１', caseB: '1' }, { caseA: '\u200b' }, { claim: '\ud800x' },
  { caseA: '…' }, { caseB: '\u0000x' }, { situation: `${situation} ${rule}` }, { claim: rule.toUpperCase() },
  { caseB: `Attenzione! ${rule}` }, { rule: '' }, { counterexample: 'entrambi' }, { counterexample: undefined }, { correct: true },
])('rifiuta casi indistinguibili, esiti ambigui e regole anticipate %#', (patch) => {
  const parsed = turn.registry.parse('explain', { ...args, example: { ...args.example, ...patch } });
  expect(parsed.call).toMatchObject({ kind: 'pedagogical', argumentError: expect.any(String) });
});

it.each([
  ['Nel caso A la replica è aggiornata.', 'Nel caso B la scrittura è in coda.'],
  ['1.000 ms', '1 ms'], ['2.500 ms', '2,5 ms'], ['x ∈ A', 'x ∉ A'], ['A → B', 'A ← B'], ['5 €', '5 $'], ['p', '¬p'],
  ['x < 3', 'x > 3'], ['−1', '1'], ['x = 0', 'x ≠ 0'], ['2', '2,5'], ['x²', 'x2'], ['x - 3', 'x + 3'],
  ['La replica ha applicato 1 modifica', 'La replica ha ricevuto 1 modifica'], ['entro 2 ore', 'dopo 2 ore'], ['1 di 2', '2 di 1'],
])('accetta una condizione distinta anche a cifre uguali (%s, %s)', (left, right) => {
  const example = { ...args.example, caseA: left, caseB: right };
  expect(turn.registry.parse('explain', { ...args, example }).args).toBeDefined();
});

import { expect, it } from 'vitest';
import { workedAnswer } from '../../../tests/fixtures/worked-example';
import { workedExampleTurn } from './worked-example';

const turn = workedExampleTurn({ conceptId: 'a', source: 'Perché i dati non sono allineati?', request: 'Un esempio' });
const { args } = workedAnswer;
const { worked, completion, independent } = args.example;

it('mostra solo il caso svolto e non apre una domanda valutabile', () => {
  const parsed = turn.registry.parse('explain', args);
  expect(parsed.args).toBeDefined();
  const { presentation, ...action } = turn.deliver(parsed.args);
  expect(presentation.message).toBe([args.example.task, '', `${args.example.variable}: ${worked.given}`, worked.step, worked.result].join('\n'));
  expect(action).not.toHaveProperty('targetIds');
  expect(action).not.toHaveProperty('previousAnswer');
  expect(action).not.toHaveProperty('question');
  expect(turn.registry.parse('exercise', { conceptId: 'a', knowledgeTarget: 'a1' }).call.kind).toBe('unknown');
});

it.each([
  { independent: { ...independent, given: '5,0 secondi' } },
  { completion: { ...completion, given: '03' } },
  { independent: { ...independent, given: '3' } },
  { worked: { ...worked, step: '' } },
  { completion: { ...completion, step: `Puoi concludere così. ${completion.result}` } },
  { completion: { ...completion, step: `${completion.step} MANCANO ancora 7 secondi!` } },
  { worked: { ...worked, result: `Conclusione: ${independent.result.replaceAll(' ', '  ').slice(0, -1)}!` } },
  { task: `Caso: ${independent.step}` },
  { worked: { ...worked, result: independent.result } },
  { independent: { ...independent, result: '\u0000invalido' } },
  { completion: { ...completion, result: '\uD800abc' } },
  { independent: { ...independent, result: '\u200b' } },
  { independent: { ...independent, step: 'x'.repeat(501) } },
  { independent: { given: '8' } },
])('rifiuta dati già visti, anticipazioni e passaggi inutilizzabili %#', (patch) => {
  expect(turn.registry.parse('explain', { ...args, example: { ...args.example, ...patch } }).call)
    .toMatchObject({ kind: 'pedagogical', argumentError: expect.any(String) });
});

it.each([{ targetIds: ['a1'] }, { previousAnswer: 'correct' }, { question: 'Ora rispondi.' }])('rifiuta una valutazione o una domanda allegata %#', (patch) => {
  expect(turn.registry.parse('explain', { ...args, ...patch }).call).toMatchObject({ argumentError: expect.any(String) });
});

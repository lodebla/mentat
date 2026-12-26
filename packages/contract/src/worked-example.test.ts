import { Value } from '@sinclair/typebox/value';
import { expect, it } from 'vitest';
import { workedAnswer } from '../../../tests/fixtures/worked-example';
import { ExampleViewSchema, RevealExampleRequestSchema } from './index';

it('prevents a server response from exposing the next solution early', () => {
  const { task, variable, completion, independent } = workedAnswer.args.example;
  const start = { task, variable, phase: 'completion', completion: { given: completion.given, step: completion.step } };
  const partial = { task, variable, phase: 'practice', completion, independent: { given: independent.given } };
  const solved = { task, variable, phase: 'review', completion, independent };
  for (const view of [start, partial, solved]) expect(Value.Check(ExampleViewSchema, view)).toBe(true);
  for (const invalid of [{ ...start, completion }, { ...partial, independent }, { ...start, independent: { given: '5' } }]) {
    expect(Value.Check(ExampleViewSchema, invalid)).toBe(false);
  }
});

it('refuses private notes, attached verdicts and unknown parts in a reveal request', () => {
  const id = '0190a9a4-0000-7000-8000-000000000999';
  const request = { commandId: id, sessionId: id, entryId: id, expectedActivationVersion: 1, part: 'completion' };
  expect(Value.Check(RevealExampleRequestSchema, request)).toBe(true);
  for (const extra of [{ note: 'dimmelo' }, { text: 'credo di sì' }, { correct: true }, { part: 'worked' }]) {
    expect(Value.Check(RevealExampleRequestSchema, { ...request, ...extra })).toBe(false);
  }
});

import { Value } from '@sinclair/typebox/value';
import { expect, it } from 'vitest';
import { contrastAnswer } from '../../../tests/fixtures/contrast';
import { ExampleViewSchema, RevealExampleRequestSchema } from './index';

it('separa i due casi dalla regola e non ammette soluzioni parziali', () => {
  const { counterexample, rule, ...cases } = contrastAnswer.args.example;
  const before = { phase: 'contrast', ...cases };
  const after = { phase: 'compared', ...cases };
  expect(Value.Check(ExampleViewSchema, before)).toBe(true);
  expect(Value.Check(ExampleViewSchema, { ...after, counterexample, rule })).toBe(true);
  for (const view of [{ ...before, rule }, { ...before, counterexample }, { ...after, rule }, { ...after, counterexample },
    { ...after, rule, counterexample: 'C' }, { ...before, caseB: undefined }, { ...before, phase: 'completion' }]) {
    expect(Value.Check(ExampleViewSchema, view)).toBe(false);
  }
});

it('la richiesta della regola non contiene appunti o giudizi', () => {
  const id = '0190a9a4-0000-7000-8000-000000000999';
  const request = { commandId: id, sessionId: id, entryId: id, expectedActivationVersion: 1, part: 'contrast' };
  expect(Value.Check(RevealExampleRequestSchema, request)).toBe(true);
  for (const extra of [{ note: 'Ipotesi B' }, { counterexample: 'A' }, { correct: true }, { part: 'compared' }]) {
    expect(Value.Check(RevealExampleRequestSchema, { ...request, ...extra })).toBe(false);
  }
});

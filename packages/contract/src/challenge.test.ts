import { Value } from '@sinclair/typebox/value';
import { expect, it } from 'vitest';
import { challengeAnswer } from '../../../tests/fixtures/challenge';
import { ExampleViewSchema, RevealExampleRequestSchema } from './index';

it('separa ciò che serve a decidere da tutto il riscontro', () => {
  const { solution, connection, limit, ...question } = challengeAnswer.args.example;
  const before = { phase: 'challenge', ...question };
  const after = { phase: 'resolved', ...challengeAnswer.args.example };
  expect(Value.Check(ExampleViewSchema, before)).toBe(true);
  expect(Value.Check(ExampleViewSchema, after)).toBe(true);
  for (const [key, value] of Object.entries({ solution, connection, limit })) {
    expect(Value.Check(ExampleViewSchema, { ...before, [key]: value })).toBe(false);
    expect(Value.Check(ExampleViewSchema, { ...after, [key]: undefined })).toBe(false);
  }
  for (const invalid of [{ decision: ' ' }, { phase: 'compared' }, { claim: 'altro' }, { facts: null }]) {
    expect(Value.Check(ExampleViewSchema, { ...before, ...invalid })).toBe(false);
  }
});

it('chiede la soluzione senza dare un voto o inviare la scelta', () => {
  const id = '0190a9a4-0000-7000-8000-000000000999';
  const request = { commandId: id, sessionId: id, entryId: id, expectedActivationVersion: 1, part: 'challenge' };
  expect(Value.Check(RevealExampleRequestSchema, request)).toBe(true);
  for (const extra of [{ part: 'resolved' }, { note: 'No' }, { correct: false }, { answer: 'Sì' }]) {
    expect(Value.Check(RevealExampleRequestSchema, { ...request, ...extra })).toBe(false);
  }
});

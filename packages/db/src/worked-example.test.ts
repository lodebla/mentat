import { expect, it } from 'vitest';
import { workedAnswer } from '../../../tests/fixtures/worked-example';
import { exampleView, revealPhase } from './worked-example';

const source = workedAnswer.args.example;
const { completion, independent } = source;

it('prevents skipping, repeating or reopening a solved case', () => {
  expect(revealPhase('completion', 'independent')).toBeNull();
  expect(revealPhase('completion', 'completion')).toBe('practice');
  expect(revealPhase('practice', 'completion')).toBeNull();
  expect(revealPhase('practice', 'independent')).toBe('review');
  expect(revealPhase('review', 'independent')).toBeNull();
  expect(revealPhase('review', 'completion')).toBeNull();
});

it('excludes future answers from the page', () => {
  const start = exampleView(source, 'completion');
  const partial = exampleView(source, 'practice');
  const solved = exampleView(source, 'review');
  expect(start).not.toHaveProperty('completion.result');
  expect(start).not.toHaveProperty('independent');
  expect(partial).toMatchObject({ completion, independent: { given: independent.given } });
  expect(partial).not.toHaveProperty('independent.step');
  expect(partial).not.toHaveProperty('independent.result');
  expect(solved).toMatchObject({ completion, independent });
});

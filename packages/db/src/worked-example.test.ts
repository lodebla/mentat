import { expect, it } from 'vitest';
import { contrastAnswer } from '../../../tests/fixtures/contrast';
import { workedAnswer } from '../../../tests/fixtures/worked-example';
import { exampleView, revealPhase } from './worked-example';

const source = workedAnswer.args.example;
const { completion, independent } = source;
const contrast = contrastAnswer.args.example;

it('prevents skipping, repeating or reopening a solved case', () => {
  expect(revealPhase('completion', 'independent')).toBeNull();
  expect(revealPhase('completion', 'completion')).toBe('practice');
  expect(revealPhase('practice', 'completion')).toBeNull();
  expect(revealPhase('practice', 'independent')).toBe('review');
  expect(revealPhase('review', 'independent')).toBeNull();
  expect(revealPhase('review', 'completion')).toBeNull();
});

it('compares the two cases once and never through the steps of a worked example', () => {
  expect(revealPhase('contrast', 'contrast')).toBe('compared');
  expect(revealPhase('compared', 'contrast')).toBeNull();
  expect(revealPhase('contrast', 'completion')).toBeNull();
  expect(revealPhase('contrast', 'independent')).toBeNull();
  expect(revealPhase('completion', 'contrast')).toBeNull();
  expect(revealPhase('practice', 'contrast')).toBeNull();
  expect(revealPhase('review', 'contrast')).toBeNull();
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

it('keeps the counterexample and the rule off the page until the comparison', () => {
  const { counterexample, rule, ...cases } = contrast;
  expect(exampleView(contrast, 'contrast')).toEqual({ phase: 'contrast', ...cases });
  expect(exampleView(contrast, 'compared')).toEqual({ phase: 'compared', ...cases, counterexample, rule });
});

it('shows only the first view when the phase belongs to the other kind', () => {
  expect(exampleView(contrast, 'review')).toEqual(exampleView(contrast, 'contrast'));
  expect(exampleView(source, 'compared')).toEqual(exampleView(source, 'completion'));
});

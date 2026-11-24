import { describe, expect, it } from 'vitest';
import { evaluateReviewerVerdict } from './exercises';
import { labelReferenceCase, missingReferenceCategories, REFERENCE_CATEGORIES } from './reference-cases';

const label = (criteria: { id: string; met: boolean }[], overrides: Partial<Parameters<typeof labelReferenceCase>[2]> = {}) => ({
  labeler: 'esperta', category: 'pass_partial_boundary', validation: { question: true, criteria: true, referenceAnswer: true }, criteria, flags: [], ...overrides,
});

describe('reference cases of the Reviewer (I15)', () => {
  it('derives the human outcome with the same rule the product applies to a Reviewer verdict', () => {
    const item = {
      itemId: 'i1', knowledgeTarget: 't1', targetRevision: '1', memoryMeasurement: 'recall', difficultyBand: 'intermediate', level: 2, type: 'open_short',
      prompt: 'Perché?', referenceAnswer: 'La chiave.', estimatedDurationSeconds: 60, version: 1, status: 'draft',
      evaluation: { criteria: ['c1', 'c2', 'c3'].map((id) => ({ id, text: `criterio ${id}`, measurement: 'recall' })) },
    };
    for (const met of [[true, true, true], [true, true, false], [true, false, false], [false, false, false]]) {
      const criteria = met.map((value, index) => ({ id: `c${index + 1}`, met: value }));
      const product = evaluateReviewerVerdict(item, 'la chiave', { criteria: criteria.map(({ id, met: value }) => ({ id, met: value, quote: value ? 'la chiave' : null })), misconceptions: [], flags: [] }, 'v');
      expect(product.status).toBe('scored');
      expect(labelReferenceCase(['c1', 'c2', 'c3'], [], label(criteria))).toMatchObject({ humanOutcome: product.status === 'scored' ? product.outcome : null });
    }
    // An off-topic answer fails whatever the criteria say, as in the product.
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }], { flags: ['off_topic'] }))).toMatchObject({ humanOutcome: 'fail' });
  });

  it('validates a case only when question, criteria and reference answer were confirmed', () => {
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }]))).toMatchObject({ status: 'validated', humanOutcome: 'pass' });
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }], { validation: { question: true, criteria: false, referenceAnswer: true } })))
      .toMatchObject({ status: 'labeled' });
  });

  it('never accepts the prompt author, an unknown category or incomplete verdicts', () => {
    expect(labelReferenceCase(['c1'], ['Autore'], label([{ id: 'c1', met: true }], { labeler: ' autore ' }))).toMatchObject({ status: 'rejected' });
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }], { category: 'easy' }))).toMatchObject({ status: 'rejected' });
    expect(labelReferenceCase(['c1', 'c2'], [], label([{ id: 'c1', met: true }]))).toMatchObject({ status: 'rejected' });
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }, { id: 'c1', met: false }]))).toMatchObject({ status: 'rejected' });
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }], { labeler: '  ' }))).toMatchObject({ status: 'rejected' });
    expect(labelReferenceCase(['c1'], [], label([{ id: 'c1', met: true }], { labeler: 'x'.repeat(121) }))).toMatchObject({ status: 'rejected', error: expect.stringContaining('120 caratteri') });
  });

  it('lists the categories a set still lacks', () => {
    expect(missingReferenceCategories({})).toEqual([...REFERENCE_CATEGORIES]);
    expect(missingReferenceCategories(Object.fromEntries(REFERENCE_CATEGORIES.map((category) => [category, 1])))).toEqual([]);
    expect(missingReferenceCategories({ ...Object.fromEntries(REFERENCE_CATEGORIES.map((category) => [category, 2])), manipulation: 0 })).toEqual(['manipulation']);
  });
});

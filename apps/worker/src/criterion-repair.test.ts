import type { ExerciseItem } from '@mentat/engine';
import { describe, expect, it } from 'vitest';
import { verifiesCriterionRepair } from './criterion-repair';

type Criterion = { id: string; text: string; measurement: 'recall' };
const criterion = (id: string, text: string): Criterion => ({ id, text, measurement: 'recall' });

function openItem(itemId: string, prompt: string, criteria: readonly Criterion[]): ExerciseItem {
  const item: ExerciseItem = {
    type: 'open_short', itemId, knowledgeTarget: 'btree', targetRevision: 1, memoryMeasurement: 'recall', difficultyBand: 'intermediate',
    level: 2, prompt, referenceAnswer: 'Each level divides the keys, so 3 page reads reach any row; a split copies half a page.',
    evaluation: { criteria: criteria.map((entry) => Object.freeze({ ...entry })) }, estimatedDurationSeconds: 90, version: 1, status: 'draft',
  };
  Object.freeze(item.evaluation.criteria);
  Object.freeze(item.evaluation);
  return Object.freeze(item);
}

const original = openItem('item-1', 'Explain why a B-tree index with 3 levels speeds up lookups.', [
  criterion('depth', 'Says that 3 levels mean 3 page reads'),
  criterion('split', 'Names the cost of a page split'),
]);
const askingPrompt = 'Explain why a B-tree index with 3 levels speeds up lookups, and name the cost of a page split.';

describe('verifiesCriterionRepair', () => {
  it('accepts a prompt that asks for the missing action, with requests keyed by the renamed final criteria in any order', () => {
    const replacement = openItem('item-2', askingPrompt, [criterion('cost', 'Names the cost of a page split'), criterion('reads', 'Says that 3 levels mean 3 page reads')]);
    const requests = [{ criterionId: 'reads', quote: 'B-tree index with 3 levels' }, { criterionId: 'cost', quote: 'cost of a page split' }];

    expect(verifiesCriterionRepair(original, replacement, Object.freeze(requests))).toBe(true);
    // One passage of the prompt may serve several criteria.
    expect(verifiesCriterionRepair(original, replacement, [{ criterionId: 'cost', quote: 'Explain' }, { criterionId: 'reads', quote: 'Explain' }])).toBe(true);
  });

  it('refuses a copy that differs only in case, spacing, punctuation and Unicode forms, even with a corrected rubric', () => {
    const copy = 'ＥＸＰＬＡＩＮ  why a b\u200Btree index, with ３ levels — speeds up lookups!';
    const replacement = openItem('item-2', copy, [criterion('depth', 'Says that 3 levels mean 3 page reads'), criterion('fast', 'Says lookups get faster')]);

    expect(verifiesCriterionRepair(original, replacement, [{ criterionId: 'depth', quote: 'levels' }, { criterionId: 'fast', quote: 'lookups' }])).toBe(false);
  });

  it('refuses a new value alone while the rubric changes only in order, IDs, numbers, case and punctuation', () => {
    const prompt = 'Explain why a B-tree index with 4 levels speeds up lookups.';
    const replacement = openItem('item-2', prompt, [criterion('b', 'names the COST of a page-split.'), criterion('a', 'Says that 4 levels mean 4 page reads')]);

    expect(verifiesCriterionRepair(original, replacement, [{ criterionId: 'a', quote: '4 levels' }, { criterionId: 'b', quote: 'B-tree' }])).toBe(false);
  });

  it('accepts a numeric variant if the rubric removes the extra constraint, even when two thresholds normalize alike', () => {
    const requirements = [criterion('a', 'At least 3 reads'), criterion('b', 'Explains the depth')];
    const before = openItem('old', 'Explain a tree of depth 3.', [...requirements, criterion('c', 'At least 5 reads')]);
    const after = openItem('new', 'Explain a tree of depth 4.', requirements);
    expect(verifiesCriterionRepair(before, after, [{ criterionId: 'b', quote: 'depth' }, { criterionId: 'a', quote: 'tree' }])).toBe(true);
  });

  it.each([['Café', 'Cafe\u200b\u0301'], ['ΑΣΑ', 'ΑΣ(Α)'], ['Σ', 'ς'], ['Σ', 'σ'], ['JOIN', 'JOIN ™']])('rejects a cosmetic rewrite of %s', (before, after) => {
    const rubric = [criterion('a', 'Definition'), criterion('b', 'Example')];
    expect(verifiesCriterionRepair(openItem('old', `Explain ${before}`, rubric), openItem('new', `Explain ${after}`, rubric),
      [{ criterionId: 'a', quote: 'Explain' }, { criterionId: 'b', quote: 'Explain' }])).toBe(false);
  });

  it('refuses requests that miss, repeat or invent a final criterion, including the initial IDs and __proto__', () => {
    const replacement = openItem('item-2', askingPrompt, [criterion('reads', 'Says that 3 levels mean 3 page reads'), criterion('cost', 'Names the cost of a page split')]);
    const reads = { criterionId: 'reads', quote: '3 levels' };

    expect(verifiesCriterionRepair(original, replacement, [reads])).toBe(false);
    expect(verifiesCriterionRepair(original, replacement, [reads, reads])).toBe(false);
    expect(verifiesCriterionRepair(original, replacement, [reads, { criterionId: 'split', quote: 'page split' }])).toBe(false);
    expect(verifiesCriterionRepair(original, replacement, [reads, { criterionId: '__proto__', quote: 'page split' }])).toBe(false);
    expect(verifiesCriterionRepair(original, replacement, [reads, { criterionId: 'cost', quote: 'page split' }, { criterionId: '__proto__', quote: 'page split' }])).toBe(false);
  });

  it('refuses quotes that are not a verbatim run of the final prompt or carry no visible letter', () => {
    const replacement = openItem('item-2', askingPrompt, [criterion('reads', 'Says that 3 levels mean 3 page reads'), criterion('cost', 'Names the cost of a page split')]);
    const withCost = (quote: string) => verifiesCriterionRepair(original, replacement, [{ criterionId: 'reads', quote: 'levels' }, { criterionId: 'cost', quote }]);

    expect(withCost('Cost of a page split')).toBe(false);
    expect(withCost('cost of a  page split')).toBe(false);
    expect(withCost('cost page split')).toBe(false);
    expect(withCost('copies half a page')).toBe(false);
    expect(withCost('3')).toBe(false);
    expect(withCost(', ')).toBe(false);
    expect(withCost('')).toBe(false);
    // U+3164 HANGUL FILLER is a letter that renders as nothing.
    const hidden = openItem('item-2', `${askingPrompt} \u3164`, [criterion('reads', 'Says that 3 levels mean 3 page reads'), criterion('cost', 'Names the cost of a page split')]);
    expect(verifiesCriterionRepair(original, hidden, [{ criterionId: 'reads', quote: 'levels' }, { criterionId: 'cost', quote: ' \u3164' }])).toBe(false);
  });

  it('refuses the same identity or a changed memory measurement', () => {
    const requests = [{ criterionId: 'depth', quote: '3 levels' }, { criterionId: 'split', quote: 'page split' }];
    const sameId = openItem('item-1', askingPrompt, [criterion('depth', 'x'), criterion('split', 'y')]);
    const noRecall: ExerciseItem = { ...openItem('item-2', askingPrompt, [criterion('depth', 'x'), criterion('split', 'y')]), memoryMeasurement: 'none' };

    expect(verifiesCriterionRepair(original, sameId, requests)).toBe(false);
    expect(verifiesCriterionRepair(original, noRecall, requests)).toBe(false);
  });
});

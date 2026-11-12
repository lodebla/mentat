import { describe, expect, it } from 'vitest';
import { planWithinBudget } from './budget.js';

describe('planWithinBudget', () => {
  it('keeps candidate order and never exceeds the remaining seconds', () => {
    const plan = planWithinBudget(
      [
        { id: 'short', estimatedDurationSeconds: 90 },
        { id: 'long', estimatedDurationSeconds: 180 },
        { id: 'fits-last', estimatedDurationSeconds: 30 },
      ],
      120,
    );

    expect(plan).toEqual({
      selectedIds: ['short', 'fits-last'],
      excludedIds: ['long'],
      usedSeconds: 120,
      remainingSeconds: 0,
    });
  });
});

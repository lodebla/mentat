import { describe, expect, it } from 'vitest';
import type { ExerciseItem } from '@mentat/engine';
import { draftMatchesRequest, finalMatchesDraft } from './exercise-preparation';

const item = (estimatedDurationSeconds: number, status: 'draft' | 'validated' = 'draft') => ({
  itemId: 'item-1', knowledgeTarget: 't1', targetRevision: 'r1', level: 2, difficultyBand: 'easy', status, estimatedDurationSeconds,
}) as unknown as ExerciseItem;
const request = { targetId: 't1', targetRevision: 'r1', level: 2, difficultyBand: 'easy' };

describe('exercise preparation and the pretest duration limit', () => {
  it('refuses a draft estimated longer than the limit of a pretest preparation', () => {
    expect(draftMatchesRequest(item(120), { ...request, maxDurationSeconds: 120 })).toBe(true);
    expect(draftMatchesRequest(item(360), { ...request, maxDurationSeconds: 120 })).toBe(false);
  });

  it('accepts any duration when the preparation has no limit', () => {
    expect(draftMatchesRequest(item(360), { ...request, maxDurationSeconds: null })).toBe(true);
    expect(draftMatchesRequest(item(360), request)).toBe(true);
  });

  it('refuses a decided item that grew past the limit', () => {
    expect(finalMatchesDraft(item(90, 'validated'), item(90), 'easy', 120)).toBe(true);
    expect(finalMatchesDraft(item(240, 'validated'), item(90), 'easy', 120)).toBe(false);
    expect(finalMatchesDraft(item(240, 'validated'), item(90), 'easy')).toBe(true);
  });
});

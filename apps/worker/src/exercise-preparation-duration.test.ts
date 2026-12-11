import { describe, expect, it } from 'vitest';
import type { ExerciseItem } from '@mentat/engine';
import { draftMatchesRequest, finalMatchesDraft } from './exercise-preparation';

const item = (estimatedDurationSeconds: number, status: 'draft' | 'validated' = 'draft', type: ExerciseItem['type'] = 'open_short') => ({
  itemId: 'item-1', knowledgeTarget: 't1', targetRevision: 'r1', level: 2, difficultyBand: 'easy', status, estimatedDurationSeconds, type,
}) as unknown as ExerciseItem;
const request = { targetId: 't1', targetRevision: 'r1', level: 2, difficultyBand: 'easy' };

describe('exercise preparation and the pretest probe', () => {
  it('refuses a draft estimated longer than the limit of a probe preparation', () => {
    expect(draftMatchesRequest(item(45), { ...request, maxDurationSeconds: 45, probe: true })).toBe(true);
    expect(draftMatchesRequest(item(90), { ...request, maxDurationSeconds: 45, probe: true })).toBe(false);
  });

  it('accepts any duration when the preparation has no limit', () => {
    expect(draftMatchesRequest(item(360), { ...request, maxDurationSeconds: null })).toBe(true);
    expect(draftMatchesRequest(item(360), request)).toBe(true);
  });

  it('refuses a probe that is not an open short question, in the draft and in the decided item', () => {
    expect(draftMatchesRequest(item(30, 'draft', 'completion'), { ...request, maxDurationSeconds: 45, probe: true })).toBe(false);
    expect(draftMatchesRequest(item(30, 'draft', 'completion'), request)).toBe(true);
    expect(finalMatchesDraft(item(30, 'validated', 'completion'), item(30), 'easy', 45, true)).toBe(false);
    expect(finalMatchesDraft(item(30, 'validated'), item(30), 'easy', 45, true)).toBe(true);
  });

  it('refuses a decided item that grew past the limit', () => {
    expect(finalMatchesDraft(item(40, 'validated'), item(40), 'easy', 45)).toBe(true);
    expect(finalMatchesDraft(item(240, 'validated'), item(40), 'easy', 45)).toBe(false);
    expect(finalMatchesDraft(item(240, 'validated'), item(40), 'easy')).toBe(true);
  });
});

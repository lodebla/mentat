import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ExerciseView } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';
import { ExercisePanel } from './exercise-panel';

const awaiting: ExerciseView = {
  phase: 'awaiting_answer', shownAt: '2026-12-16T05:55:00.000Z', exerciseId: '00000000-0000-4000-8000-000000000001', projectId: '00000000-0000-4000-8000-000000000002',
  sessionId: null, targetId: 't1', targetRevision: '1', version: 1,
  item: { itemId: 'i1', version: 1, type: 'true_false', level: 1, prompt: 'Una join conserva le righe?', estimatedDurationSeconds: 30, options: [{ id: 'o1', text: 'Vero' }, { id: 'o2', text: 'Falso' }] },
};
const html = (exercise: ExerciseView) => renderToStaticMarkup(createElement(ExercisePanel, { exercise, client: {} as MentatClient }));

describe('the exercise panel in ordinary study', () => {
  // QA A-14: the band the selection fell back from is a tester detail («Motivi delle scelte»); the learner reads the same exercise either way.
  it('shows the learner the same exercise whether or not the selection fell back to another difficulty band', () => {
    expect(html({ ...awaiting, difficultyNotice: 'band_unavailable' })).toBe(html(awaiting));
  });
});

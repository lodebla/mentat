import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '@mentat/contract';
import type { MentatClient } from '@mentat/sdk';
import { TestOutPanel } from './assessment-panels';

const PROJECT = '00000000-0000-4000-8000-000000000002';
const exercise = (n: number) => `00000000-0000-4000-8000-00000000001${n}`;

/** A concluded test-out of «basi»: the earlier pass of b-1 is excluded (contested), the last trial, b-2, passed. */
const snapshot = {
  projectId: PROJECT,
  roadmap: { proposal: { targets: [
    { id: 'b-1', conceptId: 'basi', revision: '1', statement: 'Scegliere una colonna', requiredLevel: 2 },
    { id: 'b-2', conceptId: 'basi', revision: '1', statement: 'Filtrare le righe', requiredLevel: 2 },
  ] } },
  exercises: [],
  testOut: {
    runId: '00000000-0000-4000-8000-000000000003', conceptId: 'basi', status: 'concluded', conclusionReason: 'exhausted', currentExerciseId: null,
    preparing: false, explainAgain: null,
    targets: [
      { targetId: 'b-1', targetRevision: '1', requiredLevel: 2, exerciseId: exercise(1), outcome: 'excluded' },
      { targetId: 'b-2', targetRevision: '1', requiredLevel: 2, exerciseId: exercise(2), outcome: 'pass' },
    ],
  },
} as unknown as ProjectSnapshot;

const rows = () => [...renderToStaticMarkup(createElement(TestOutPanel, { snapshot, conceptId: 'basi', provisionals: [], client: {} as MentatClient, onReload: () => undefined }))
  .matchAll(/<li>(.*?)<\/li>/g)].map(([, row]) => row!.replace(/<[^>]+>/g, ''));

describe('the test-out panel', () => {
  // LEARNQA: only the last trial has its correction panel; an earlier excluded result says in words that it does not count.
  it('shows an excluded result as not counting, never as correct', () => {
    const [excluded, passed] = rows();
    expect(excluded).toBe('Scegliere una colonna — livello richiesto 2: non conta: risposta dopo un chiarimento o contestata');
    expect(excluded).not.toContain('corretta');
    expect(passed).toBe('Filtrare le righe — livello richiesto 2: corretta');
  });
});

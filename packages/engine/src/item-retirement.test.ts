import { describe, expect, it } from 'vitest';
import { retirementsForRoadmapEffects } from './index.js';
import type { RoadmapPatchEffect } from './index.js';

const revision = (targetId: string, previousRevision: string, currentRevision: string): RoadmapPatchEffect => ({
  type: 'target_revision_created', targetId, previousRevision, currentRevision, requiresReconfirmation: true, historicalEvidencePreserved: true,
});
const pool = [
  { itemId: 'a', targetId: 't1', targetRevision: 'r1' },
  { itemId: 'b', targetId: 't1', targetRevision: 'r1' },
  { itemId: 'old', targetId: 't1', targetRevision: 'r0' },
  { itemId: 'other', targetId: 't2', targetRevision: 'r1' },
];

describe('retirements caused by Roadmap effects', () => {
  it('retires exactly the items on the replaced revision of the changed target, naming the new revision', () => {
    expect(retirementsForRoadmapEffects([revision('t1', 'r1', 'r2')], pool)).toEqual([
      { itemId: 'a', reason: 'revision_changed', currentRevision: 'r2' },
      { itemId: 'b', reason: 'revision_changed', currentRevision: 'r2' },
    ]);
  });

  it('ignores every other effect', () => {
    expect(retirementsForRoadmapEffects([
      { type: 'prerequisite_changed', action: 'added', conceptId: 'c', prerequisiteId: 'p' },
      { type: 'target_replaced', oldTargetId: 't1', newTargetId: 't9', archivedAt: '2026-01-01T00:00:00.000Z', inheritedEvidence: false },
    ], pool)).toEqual([]);
  });

  it('names each item once even when two effects hit it', () => {
    expect(retirementsForRoadmapEffects([revision('t1', 'r1', 'r2'), revision('t1', 'r1', 'r2')], pool)).toHaveLength(2);
  });
});

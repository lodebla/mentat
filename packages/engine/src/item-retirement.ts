import type { RoadmapPatchEffect } from './roadmap';

/** Why a pool item leaves the pool for good (§7): only discrete events retire an item, never statistics. */
export type ItemRetirementReason = 'revision_changed' | 'contested' | 'manual' | 'source_archived';

/** The identity of a pool item an effect may retire. */
export interface RetirablePoolItem {
  readonly itemId: string;
  readonly targetId: string;
  readonly targetRevision: string;
}

export interface RevisionRetirement {
  readonly itemId: string;
  readonly reason: 'revision_changed';
  /** The revision of the target the replacement is generated for. */
  readonly currentRevision: string;
}

/**
 * The pool items a confirmed roadmap patch retires: those of a target whose revision changed, on the revision it replaced.
 * Pure over the effects Roadmap calculates; it never decides anything about evidences or open administrations.
 */
export function retirementsForRoadmapEffects(effects: readonly RoadmapPatchEffect[], pool: readonly RetirablePoolItem[]): RevisionRetirement[] {
  const retirements = new Map<string, RevisionRetirement>();
  for (const effect of effects) {
    if (effect.type !== 'target_revision_created') continue;
    for (const item of pool) {
      if (item.targetId === effect.targetId && item.targetRevision === effect.previousRevision) {
        retirements.set(item.itemId, { itemId: item.itemId, reason: 'revision_changed', currentRevision: effect.currentRevision });
      }
    }
  }
  return [...retirements.values()];
}

import { describe, expect, it } from 'vitest';
import type { ProjectSnapshot } from '@mentat/contract';
import { canRetryRequest, patchDecision } from './roadmap-patch-state';

const approved = { version: 4, status: 'approved' } as const;
const patch: NonNullable<ProjectSnapshot['roadmapPatch']> = {
  version: 2, baseVersion: 4, status: 'proposed', request: 'Togli il prerequisito', workId: 'second', previousWorkId: 'first',
  operations: [{ type: 'remove_prerequisite', prerequisiteId: 'keys', conceptId: 'join' }], effects: [],
  preview: { version: '5', concepts: [], targets: [], performances: [] }, issues: [], failure: null,
  createdAt: '2026-01-01T10:00:00Z', completedAt: '2026-01-01T10:01:00Z', appliedAt: null, appliedRoadmapVersion: null,
};
const confirmation = { commandId: 'consent', workId: patch.workId, expectedPatchVersion: 2, expectedRoadmapVersion: 4 };
const request = { commandId: 'request', expectedPatchVersion: 1, expectedRoadmapVersion: 4, request: patch.request };

describe('deciding on a roadmap change after an interruption', () => {
  it('only offers the previous consent for the exact work, proposal and roadmap', () => {
    expect(patchDecision(approved, patch, confirmation)).toBe('retry');
    for (const change of [{ workId: 'first' }, { expectedPatchVersion: 1 }, { expectedRoadmapVersion: 3 }]) {
      expect(patchDecision(approved, patch, { ...confirmation, ...change })).toBe('confirm');
    }
    expect(patchDecision(approved, patch)).toBe('confirm');
  });

  it('does not renew consent on a newer roadmap or when approval is missing', () => {
    expect(patchDecision({ ...approved, version: 5 }, patch, confirmation)).toBe('stale');
    expect(patchDecision({ ...approved, status: 'proposed' }, patch, confirmation)).toBe('stale');
    expect(patchDecision(undefined, patch)).toBe('stale');
    expect(patchDecision(approved, undefined, confirmation)).toBe('none');
  });

  it('refuses retries for blocked or missing previews, not for warnings', () => {
    const issue = { code: 'cycle', severity: 'blocking' as const, control: 'acyclicity', message: 'Cycle', affected: [] };
    expect(patchDecision(approved, { ...patch, issues: [issue] }, confirmation)).toBe('blocked');
    expect(patchDecision(approved, { ...patch, preview: null }, confirmation)).toBe('blocked');
    expect(patchDecision(approved, { ...patch, issues: [{ ...issue, code: 'unused_concept', severity: 'warning' }] }, confirmation)).toBe('retry');
    for (const status of ['pending', 'failed'] as const) {
      expect(patchDecision(approved, { ...patch, status }, confirmation)).toBe(status);
    }
  });

  it('closes the decision when the fact arrives before the receipt', () => {
    const applied = { ...patch, status: 'applied' as const, appliedRoadmapVersion: 5 };
    expect(patchDecision({ ...approved, version: 5 }, applied, confirmation)).toBe('applied');
    expect(patchDecision({ ...approved, version: 5 }, { ...patch, version: 3, baseVersion: 5, workId: 'third' }, confirmation)).toBe('confirm');
  });

  it('recovers the initial send or a pending enqueue but never revives a superseded request', () => {
    const first = { commandId: 'first', expectedRoadmapVersion: 4, request: patch.request };
    expect(canRetryRequest(approved, undefined, first)).toBe(true);
    expect(canRetryRequest(approved, patch, first)).toBe(false);
    expect(canRetryRequest(approved, { ...patch, version: 1 }, request)).toBe(true);
    const waiting = { ...patch, status: 'pending' as const };
    expect(canRetryRequest(approved, waiting, request)).toBe(true);
    expect(canRetryRequest(approved, { ...waiting, version: 1 }, first)).toBe(true);
    expect(canRetryRequest(approved, { ...waiting, request: 'Sposta il nodo' }, request)).toBe(false);
    expect(canRetryRequest(approved, { ...waiting, version: 3 }, request)).toBe(false);
    expect(canRetryRequest({ ...approved, version: 5 }, waiting, request)).toBe(false);
    expect(canRetryRequest(approved, patch, request)).toBe(false);
  });
});

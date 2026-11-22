import { describe, expect, it } from 'vitest';
import { renewCodeLinkedTargets } from './index.js';
import type { RoadmapProposal } from './index.js';

const now = new Date('2026-03-02T10:00:00.000Z');

const roadmap: RoadmapProposal = {
  version: '4',
  concepts: [
    { id: 'replica', title: 'Ritardo della replica', estimatedMinutes: 30, prerequisiteIds: ['base'], codeRefs: [{ path: 'src/replica.ts', startLine: 1, endLine: 3 }] },
    { id: 'folder', title: 'Struttura', estimatedMinutes: 20, prerequisiteIds: [], codeRefs: [{ path: 'src' }] },
    { id: 'base', title: 'Latenza', estimatedMinutes: 25, prerequisiteIds: [] },
    { id: 'empty', title: 'Senza codice', estimatedMinutes: 25, prerequisiteIds: [], codeRefs: [] },
  ],
  targets: [
    { id: 'replica-1', conceptId: 'replica', revision: '1', statement: 'Spiegare applyLag', requiredLevel: 2 },
    { id: 'replica-2', conceptId: 'replica', revision: '9', statement: 'Modificare applyLag', requiredLevel: 3 },
    { id: 'folder-1', conceptId: 'folder', revision: 'r', statement: 'Orientarsi in src', requiredLevel: 1 },
    { id: 'base-1', conceptId: 'base', revision: '1', statement: 'Definire la latenza', requiredLevel: 2 },
    { id: 'empty-1', conceptId: 'empty', revision: '2', statement: 'Ricordare la regola', requiredLevel: 2 },
  ],
  performances: [{ id: 'p', description: 'Modificare applyLag', conceptIds: ['replica'] }],
  archivedTargets: [{ target: { id: 'old', conceptId: 'replica', revision: '1', statement: 'Vecchio obiettivo', requiredLevel: 2 }, archivedAt: '2026-01-01T00:00:00.000Z' }],
  targetRevisionHistory: [{ target: { id: 'replica-2', conceptId: 'replica', revision: '8', statement: 'Modificare applyLag', requiredLevel: 3 }, supersededAt: '2026-02-01T00:00:00.000Z', supersededByRevision: '9' }],
};

describe('renewCodeLinkedTargets: a new copy of the repository asks to reconfirm every code-linked target', () => {
  it('gives every target of a concept with code references a new revision with the same statement and level', () => {
    const renewed = renewCodeLinkedTargets({ roadmap, now });
    expect(renewed.proposal.targets).toEqual([
      { id: 'replica-1', conceptId: 'replica', revision: '2', statement: 'Spiegare applyLag', requiredLevel: 2 },
      { id: 'replica-2', conceptId: 'replica', revision: '10', statement: 'Modificare applyLag', requiredLevel: 3 },
      { id: 'folder-1', conceptId: 'folder', revision: 'r#2', statement: 'Orientarsi in src', requiredLevel: 1 },
      { id: 'base-1', conceptId: 'base', revision: '1', statement: 'Definire la latenza', requiredLevel: 2 },
      { id: 'empty-1', conceptId: 'empty', revision: '2', statement: 'Ricordare la regola', requiredLevel: 2 },
    ]);
    expect(renewed.effects).toEqual([
      { type: 'target_revision_created', targetId: 'replica-1', previousRevision: '1', currentRevision: '2', requiresReconfirmation: true, historicalEvidencePreserved: true },
      { type: 'target_revision_created', targetId: 'replica-2', previousRevision: '9', currentRevision: '10', requiresReconfirmation: true, historicalEvidencePreserved: true },
      { type: 'target_revision_created', targetId: 'folder-1', previousRevision: 'r', currentRevision: 'r#2', requiresReconfirmation: true, historicalEvidencePreserved: true },
    ]);
  });

  it('keeps the superseded revisions in the history, archived targets as they were, and versions the structure', () => {
    const renewed = renewCodeLinkedTargets({ roadmap, now });
    expect(renewed.proposal.targetRevisionHistory).toEqual([
      ...roadmap.targetRevisionHistory!,
      { target: roadmap.targets[0], supersededAt: now.toISOString(), supersededByRevision: '2' },
      { target: roadmap.targets[1], supersededAt: now.toISOString(), supersededByRevision: '10' },
      { target: roadmap.targets[2], supersededAt: now.toISOString(), supersededByRevision: 'r#2' },
    ]);
    expect(renewed.proposal.archivedTargets).toEqual(roadmap.archivedTargets);
    expect(renewed.proposal.concepts).toEqual(roadmap.concepts);
    expect(renewed.proposal.performances).toEqual(roadmap.performances);
    expect(renewed.proposal.version).toBe('5');
    expect(roadmap.targets[0]!.revision).toBe('1');
  });

  it('changes nothing when no concept cites code', () => {
    const general: RoadmapProposal = { ...roadmap, concepts: roadmap.concepts.filter(({ codeRefs }) => !codeRefs?.length), targets: roadmap.targets.filter(({ conceptId }) => conceptId === 'base' || conceptId === 'empty') };
    const renewed = renewCodeLinkedTargets({ roadmap: general, now });
    expect(renewed.effects).toEqual([]);
    expect(renewed.proposal).toEqual(general);
  });
});

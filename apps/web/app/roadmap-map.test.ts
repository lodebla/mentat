import { describe, expect, it } from 'vitest';
import { archivedTargetStatement, describeMapState, nodeState, type NodeState } from './roadmap-map';

describe('accessible roadmap state', () => {
  it('keeps history, availability, current facts and recommendation distinct', () => {
    const base: NodeState = { progress: 'appreso', availability: 'aperto con riserva', mastery: 'da riconfermare', memory: 'da ripassare', recommended: true, learnedTargets: 3, totalTargets: 4 };
    expect(describeMapState(base)).toBe('Progresso storico: appreso, 3 di 4 obiettivi appresi. Disponibilità: aperto con riserva. Padronanza corrente: da riconfermare. Memoria: da ripassare. Consigliato.');
    for (const mastery of ['non disponibile', 'consolidata'] as const) expect(describeMapState({ ...base, mastery })).toContain(`Padronanza corrente: ${mastery}.`);
    for (const memory of ['non disponibile', 'consolidata'] as const) expect(describeMapState({ ...base, memory })).toContain(`Memoria: ${memory}.`);
    for (const progress of ['non iniziato', 'in corso'] as const) expect(describeMapState({ ...base, progress })).toContain(`Progresso storico: ${progress}`);
    for (const availability of ['disponibile', 'non ancora raccomandato', 'consigliabile con riserva'] as const) expect(describeMapState({ ...base, availability })).toContain(`Disponibilità: ${availability}.`);
    expect(describeMapState({ ...base, recommended: false })).toContain('Non consigliato.');
  });
});

describe('node state from the learning projection', () => {
  const projection = { conceptId: 'joins', availability: 'available' as const, isOpen: true, progress: 'learned' as const, targetCount: 2, learnedTargetCount: 2, reconfirmTargetIds: [] as string[], prerequisites: [] };
  it('says «da riconfermare» when the backend marks a target of the current revision without current support, keeping the historical progress', () => {
    expect(nodeState({ ...projection, reconfirmTargetIds: ['t1'] }, 2)).toMatchObject({ progress: 'appreso', mastery: 'da riconfermare', learnedTargets: 2 });
    expect(nodeState(projection, 2).mastery).toBe('non disponibile');
  });
});

describe('archived node targets', () => {
  const proposal = {
    version: '1', concepts: [{ id: 'inner', title: 'Inner', estimatedMinutes: 30, prerequisiteIds: [] }],
    targets: [{ id: 'j1', conceptId: 'inner', revision: '1', statement: 'Spiegare una join', requiredLevel: 2 as const }],
    performances: [],
    archivedTargets: [{ target: { id: 'x1', conceptId: 'old', revision: '1', statement: 'Ricordare il vecchio', requiredLevel: 2 as const }, archivedAt: '2026-01-01T00:00:00.000Z' }],
  };
  it('reads a removed target from the archive and a transferred one (split, merge) from the active structure', () => {
    expect(archivedTargetStatement(proposal, 'x1')).toBe('Ricordare il vecchio');
    expect(archivedTargetStatement(proposal, 'j1')).toBe('Spiegare una join');
  });
});

import { describe, expect, it } from 'vitest';
import { recommendedNextNodes } from '@mentat/engine';
import { archivedTargetStatement, describeMapState, nextMapZoom, nodeState, prerequisiteReadiness, type NodeState } from './roadmap-map';

describe('accessible roadmap state', () => {
  it('keeps history, availability, current facts and recommendation distinct', () => {
    const base: NodeState = { progress: 'appreso', availability: 'con riserva', mastery: 'da riconfermare', memory: 'da ripassare', recommended: true, learnedTargets: 3, totalTargets: 4 };
    expect(describeMapState(base)).toBe('Progresso storico: appreso. Obiettivi appresi: 3 di 4. Disponibilità: con riserva. Padronanza corrente: da riconfermare. Memoria: da ripassare. Consigliato.');
    expect(describeMapState({ ...base, progress: 'in corso', learnedTargets: 0, totalTargets: 1 })).toContain('Obiettivi appresi: 0 di 1.');
    for (const mastery of ['non disponibile', 'consolidata'] as const) expect(describeMapState({ ...base, mastery })).toContain(`Padronanza corrente: ${mastery}.`);
    for (const memory of ['non disponibile', 'consolidata'] as const) expect(describeMapState({ ...base, memory })).toContain(`Memoria: ${memory}.`);
    for (const progress of ['da iniziare', 'in corso'] as const) expect(describeMapState({ ...base, progress })).toContain(`Progresso storico: ${progress}`);
    for (const availability of ['disponibile', 'più avanti'] as const) expect(describeMapState({ ...base, availability })).toContain(`Disponibilità: ${availability}.`);
    expect(describeMapState({ ...base, recommended: false })).toContain('Non consigliato.');
  });
});

describe('node state from the learning projection', () => {
  const projection = { conceptId: 'joins', availability: 'available' as const, isOpen: true, progress: 'learned' as const, targetCount: 2, learnedTargetCount: 2, reconfirmTargetIds: [] as string[], prerequisites: [] };
  it('says «da riconfermare» when the backend marks a target of the current revision without current support, keeping the historical progress', () => {
    expect(nodeState({ ...projection, reconfirmTargetIds: ['t1'] }, 2)).toMatchObject({ progress: 'appreso', mastery: 'da riconfermare', learnedTargets: 2 });
    expect(nodeState(projection, 2).mastery).toBe('non disponibile');
  });

  // CLEAR1: the production state in which the map showed «sconto-singolo» «con riserva · Consigliato» while «percentuali-base» was in study.
  it('lists in «Prossimo nodo» every node the map shows «Consigliato», except the node in study', () => {
    const node = (conceptId: string, recommendation: 'standard' | 'relaxed' | null, progress: 'unseen' | 'learning' | 'learned', availability: 'available' | 'available_relaxed' | 'locked') =>
      ({ conceptId, availability, isOpen: false, recommendation, progress, targetCount: 4, learnedTargetCount: progress === 'learning' ? 1 : 0, reconfirmTargetIds: [] as string[], prerequisites: [] });
    const availability = [
      node('percentuali-base', 'standard', 'learning', 'available'), node('sconto-singolo', 'relaxed', 'unseen', 'available_relaxed'),
      node('sconti-successivi', null, 'unseen', 'locked'), node('prezzo-iniziale', null, 'unseen', 'locked'), node('confronto-offerte', null, 'unseen', 'locked'),
      node('percentuali-ripasso', 'standard', 'learned', 'available'),
    ];
    const badges = availability.filter((projection) => nodeState(projection, 4).recommended).map(({ conceptId }) => conceptId);
    expect(badges).toEqual(['percentuali-base', 'sconto-singolo']);
    expect(nodeState(availability[1], 4)).toMatchObject({ availability: 'con riserva', recommended: true });
    expect(recommendedNextNodes('percentuali-base', availability).map(({ conceptId }) => conceptId)).toEqual(badges.filter((id) => id !== 'percentuali-base'));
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

// QA F-04: the node detail is ordinary view; the pretest's classification reaches the learner in words, never as its code.
describe('prerequisite readiness in the node detail', () => {
  const prerequisite = { conceptId: 'joins', targetCount: 2, attemptedTargetCount: 1, learnedTargetCount: 0, requiredLearnedTargetCount: 2 };
  it('names every pretest classification in words, a different one each, and none when the pretest said nothing', () => {
    const codes = ['verified_l2', 'presumed_known', 'needs_check', 'unassessed'] as const;
    const texts = codes.map((pretestClassification) => prerequisiteReadiness({ ...prerequisite, pretestClassification }));
    for (const [index, text] of texts.entries()) expect(text).not.toMatch(new RegExp(`${codes[index]}|_`));
    expect(new Set(texts).size).toBe(codes.length);
    expect(prerequisiteReadiness({ ...prerequisite, pretestClassification: null })).not.toMatch(/pretest/i);
  });
});

describe('zoom from a whole roadmap overview', () => {
  it('never reverses the requested direction, even for an unrounded fit or a small pinch', () => {
    for (const overview of [0.29, 0.312, 0.399, 0.4]) {
      expect(nextMapZoom(overview, 1 / 1.25)).toBe(overview);
      expect(nextMapZoom(overview, 1 / 1.1)).toBe(overview);
      expect(nextMapZoom(overview, 1)).toBe(overview);
    }
    expect(nextMapZoom(0.704, 1.001)).toBe(0.704);
    expect(nextMapZoom(0.706, 0.999)).toBe(0.706);
  });

  it('allows zooming in from an overview and bounds manual zoom in both directions', () => {
    expect(nextMapZoom(0.29, 1.25)).toBe(0.4);
    expect(nextMapZoom(0.5, 1.25)).toBe(0.63);
    expect(nextMapZoom(1, 1 / 1.25)).toBe(0.8);
    expect(nextMapZoom(0.41, 0.9)).toBe(0.4);
    expect(nextMapZoom(1.5, 1.25)).toBe(1.6);
  });
});

import { describe, expect, it } from 'vitest';
import { describeMapState, type NodeState } from './roadmap-map';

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

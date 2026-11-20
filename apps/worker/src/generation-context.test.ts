import { describe, expect, it } from 'vitest';
import { relevantTargets } from './generation-context';

const roadmap = {
  concepts: [
    { id: 'tables', title: 'Tabelle', prerequisiteIds: [] },
    { id: 'keys', title: 'Chiavi', prerequisiteIds: ['tables'] },
    { id: 'joins', title: 'Join', prerequisiteIds: ['keys'] },
    { id: 'windows', title: 'Funzioni finestra', prerequisiteIds: ['tables'] },
  ],
  targets: [
    { id: 't-tables', conceptId: 'tables', statement: 'Descrivere una tabella' },
    { id: 't-keys', conceptId: 'keys', statement: 'Spiegare la chiave primaria' },
    { id: 't-joins', conceptId: 'joins', statement: 'Spiegare una join tra ordini e clienti' },
    { id: 't-windows', conceptId: 'windows', statement: 'Usare una funzione finestra' },
  ],
};

describe('relevantTargets', () => {
  it('takes the target and the targets of every concept it depends on, directly or not, and no other', () => {
    const { targetIds } = relevantTargets(roadmap, 't-joins');
    expect([...targetIds].sort()).toEqual(['t-joins', 't-keys', 't-tables']);
  });

  it('names the target and its concept with distinctive words, without short or common ones', () => {
    const { terms } = relevantTargets(roadmap, 't-joins');
    expect(terms).toEqual(expect.arrayContaining(['spiegare', 'join', 'ordini', 'clienti']));
    expect(terms).not.toContain('una');
    expect(terms).not.toContain('tra');
  });

  it('falls back to the target alone when the roadmap does not know it', () => {
    expect(relevantTargets(roadmap, 'sconosciuto')).toEqual({ targetIds: ['sconosciuto'], terms: [] });
  });
});

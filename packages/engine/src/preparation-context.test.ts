import { describe, expect, it } from 'vitest';
import { preparationContext } from './preparation-context';

const goal = { expectedKnowledge: 'Come funzionano le join', expectedCapabilities: 'Scrivere query' };

describe('preparationContext', () => {
  it('points to the competenze while none is confirmed, with the proposed ones', () => {
    expect(preparationContext({ goal, performances: { confirmed: [], proposalStatus: 'pending' } })).toEqual({
      obiettivo: { cosaVuoleSapere: 'Come funzionano le join', cosaVuoleSaperFare: 'Scrivere query' },
      competenze: { stato: 'in proposta', confermate: [], proposte: [] },
      roadmap: { stato: 'da creare' },
      passo: 'Attendere le competenze proposte, poi correggerle e confermarle.',
    });
    const proposed = preparationContext({ goal, performances: { confirmed: [], proposed: [{ statement: 'Scrivere una join' }], proposalStatus: 'completed' } });
    expect(proposed.competenze).toEqual({ stato: 'proposte, da confermare', confermate: [], proposte: ['Scrivere una join'] });
    expect(proposed.passo).toBe('Scegliere e confermare le competenze.');
    expect(preparationContext({ goal: null }).competenze.stato).toBe('da scegliere');
    expect(preparationContext({ goal, performances: { confirmed: [], proposalStatus: 'failed' } }).competenze.stato).toBe('proposta non riuscita');
  });

  it('follows the roadmap once the competenze are confirmed', () => {
    const performances = { confirmed: [{ statement: 'Scrivere query' }], proposed: [{ statement: 'Scrivere query' }], proposalStatus: 'completed' as const };
    expect(preparationContext({ goal, performances })).toMatchObject({ competenze: { stato: 'confermate', confermate: ['Scrivere query'], proposte: [] }, roadmap: { stato: 'da creare' }, passo: 'Generare la roadmap.' });
    expect(preparationContext({ goal, performances, roadmap: { status: 'pending', proposal: null } })).toMatchObject({ roadmap: { stato: 'in creazione' }, passo: 'Attendere: la roadmap è in creazione.' });
    expect(preparationContext({ goal, performances, roadmap: { status: 'failed', proposal: null } })).toMatchObject({ roadmap: { stato: 'creazione non riuscita' }, passo: 'Generare di nuovo la roadmap.' });
  });

  it('gives the proposal as node titles with their prerequisites by title', () => {
    const proposal = { concepts: [{ id: 'joins', title: 'Join', prerequisiteIds: [] }, { id: 'subquery', title: 'Subquery', prerequisiteIds: ['joins'] }] };
    expect(preparationContext({ goal, performances: { confirmed: [{ statement: 'Scrivere query' }] }, roadmap: { status: 'proposed', proposal } }).roadmap).toEqual({
      stato: 'da approvare', nodi: [{ titolo: 'Join', prerequisiti: [] }, { titolo: 'Subquery', prerequisiti: ['Join'] }],
    });
    expect(preparationContext({ goal, performances: { confirmed: [{ statement: 'Scrivere query' }] }, roadmap: { status: 'proposed', proposal } }).passo)
      .toBe('Guardare la mappa della roadmap e approvarla, oppure chiedere una modifica.');
  });
});

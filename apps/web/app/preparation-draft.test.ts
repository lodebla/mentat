import { describe, expect, it } from 'vitest';
import { performanceView } from './preparation-draft';

const balance = { id: '8733bf72-f0cd-49a1-b444-1836242672f9', statement: 'Calcolare il saldo' };
const refund = { id: 'f5c34b37-76c5-4e49-9b1d-9f87046d99a2', statement: 'Controllare un rimborso' };
const replacement = { ...refund, statement: 'Motivare il rimborso' };
const proposal = { version: 0, proposed: [balance, refund], confirmed: [] };
const saved = { version: 1, proposed: [replacement], confirmed: [balance, refund] };
const request = { version: 0, items: [balance, refund], commandId: '019a2af9-0c9d-7412-ab34-b698fa7f218d' };

describe('reviewing the target performances before generation', () => {
  it('only preselects new suggestions when the learner has not made a choice', () => {
    expect(performanceView(proposal, null).items).toEqual(proposal.proposed);
    expect(performanceView(proposal, { version: 0, items: [] }).items).toEqual([]);
    expect(performanceView(proposal, { version: 0, items: [refund] }).items).toEqual([refund]);
    expect(performanceView(saved, null).items).toEqual(saved.confirmed);
  });

  it('a change of version settles the request only if the stored rows agree in order, identity and text', () => {
    expect(performanceView(proposal, request).state).toBe('uncertain');
    expect(performanceView(saved, request).state).toBe('settled');
    for (const confirmed of [[refund, balance], [balance, replacement], [balance, { ...refund, id: 'fd82bcaf-1607-4780-a36d-53bccd8abf01' }], [balance]]) {
      const view = performanceView({ ...saved, confirmed }, request);
      expect(view.state).toBe('conflict');
      expect(view.items).toEqual(request.items);
    }
  });

  it('a version received late cannot acknowledge a retry of the same words', () => {
    const newer = { ...request, version: 2 };
    expect(performanceView(saved, newer).state).toBe('conflict');
    expect(performanceView({ ...saved, version: 2 }, newer).state).toBe('uncertain');
  });
});

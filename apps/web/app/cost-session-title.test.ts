import { describe, expect, it } from 'vitest';
import { costSessionTitle } from './cost-session-title';

const session = (sessionId: string, startedAt: string, extra: { kind?: 'study' | 'review'; status?: 'active' | 'suspended' } = {}) => ({
  sessionId, nodeId: 'joins', status: extra.status ?? 'suspended', kind: extra.kind ?? 'study', activationVersion: 1, startedAt, activatedAt: startedAt, activities: [],
});

describe('costSessionTitle', () => {
  const first = session('11111111-1111-4111-8111-111111111111', '2026-03-01T10:00:00.000Z');
  const second = session('22222222-2222-4222-8222-222222222222', '2026-03-01T11:30:15.000Z', { status: 'active' });
  const review = session('33333333-3333-4333-8333-333333333333', '2026-03-02T09:00:00.000Z', { kind: 'review' });
  const sessions = [first, second, review];

  it('tells two sessions on the same node apart, by start and by state, with the node in both', () => {
    const titles = [first, second].map((entry) => costSessionTitle(sessions, entry.sessionId));
    expect(new Set(titles).size).toBe(2);
    expect(titles[0]).toContain('sul nodo joins');
    expect(titles[0]).toContain('in pausa');
    expect(titles[1]).toContain('sul nodo joins');
    expect(titles[1]).toContain('attiva');
    expect(titles[1]).toContain('11:30:15');
  });

  it('names a review session as such, and a session that is no longer listed by the start of its id', () => {
    expect(costSessionTitle(sessions, review.sessionId)).toContain('Sessione di ripasso sul nodo joins');
    expect(costSessionTitle(sessions, '44444444-4444-4444-8444-444444444444')).toBe('Sessione non più in elenco (44444444)');
  });
});

import { describe, expect, it } from 'vitest';
import { historyExcerpt, searchTerms } from './history-search';

describe('searchTerms', () => {
  it('splits a query into lowercase words and digits, dropping operators and punctuation', () => {
    expect(searchTerms('"Ricordo_Condiviso" -escluso OR 41b7!')).toEqual(['ricordo', 'condiviso', 'escluso', '41b7']);
  });
});

describe('historyExcerpt', () => {
  it('returns a short text whole', () => {
    expect(historyExcerpt('Una frase breve.', ['frase'], 300)).toBe('Una frase breve.');
  });

  it('centres a long text on the first matching term and marks the cuts', () => {
    const text = `${'a '.repeat(400)}ricordoCondiviso_41b7 ${'b '.repeat(400)}`;
    const excerpt = historyExcerpt(text, ['ricordocondiviso'], 300);
    expect(excerpt).toContain('ricordoCondiviso_41b7');
    expect(excerpt.startsWith('…')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(excerpt.length).toBeLessThanOrEqual(302);
    expect(excerpt.length).toBeGreaterThan(250);
  });

  it('starts at the beginning when the term is near it and never cuts before the text', () => {
    const excerpt = historyExcerpt(`Inizio con termine ${'x'.repeat(600)}`, ['termine'], 300);
    expect(excerpt.startsWith('Inizio')).toBe(true);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  it('falls back to the start of the text when no term appears (stemmed matches)', () => {
    expect(historyExcerpt('y'.repeat(500), ['assente'], 300)).toBe(`${'y'.repeat(300)}…`);
  });
});

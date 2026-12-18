import { describe, expect, it } from 'vitest';
import { minimizePersonalData, minimizePersonalDataIn } from './personal-data';

describe('personal data minimization (controlled cases)', () => {
  it.each([
    ['Sono Giulia Bianchi, scrivimi a giulia.bianchi@example.org o chiamami al +39 333 123 4567: ok', 'Sono [nome], scrivimi a [email] o chiamami al [telefono]: ok'],
    ['mi chiamo Marco e studio Git', 'mi chiamo [nome] e studio Git'],
    ['Ne ho parlato con Giulia ieri', 'Ne ho parlato con [nome] ieri'],
    ['Ciao, oggi con Paolo, Sara e Luca ripasso', 'Ciao, oggi con [nome], [nome] e [nome] ripasso'],
    ['Ieri ho parlato con Anna Maria Rossi del progetto', 'Ieri ho parlato con [nome] del progetto'],
    ['My name is Jane Doe, call me at (555) 123-4567', 'My name is [nome], call me at [telefono]'],
    ['Telefono fisso 06 1234 5678, cellulare 3331234567.', 'Telefono fisso [telefono], cellulare [telefono].'],
    ['Il mio sito è https://giulia.example.org/cv?x=1 e www.example.org', 'Il mio sito è [link] e [link]'],
    ['La chiave è sk-abcdefghijklmnop1234 e il token ghp_abcdefghijklmnopqrstuvwxyz0123', 'La chiave è [segreto] e il token [segreto]'],
    ['password: Zq8vT3kLm9Wx2Rb7Np4Hs6Yc1Gd5Jf0Ae', 'password: [segreto]'],
  ])('removes what it recognizes: %s', (text, minimized) => {
    expect(minimizePersonalData(text)).toBe(minimized);
  });

  it('removes the identifiers the instance knows, whatever their case', () => {
    expect(minimizePersonalData('Sono learner42 e il file Appunti-Giulia.md è mio', { knownIdentifiers: ['learner42', 'appunti-giulia.md'] }))
      .toBe('Sono [identificativo] e il file [identificativo] è mio');
  });

  it.each([
    'La data è 2026-01-02 e il valore è 3.14159265',
    'Procedo per passi contenutoAdmin_4d0c',
    'Uso git rebase e poi git push origin main',
    'Il ciclo for scorre 12 elementi in 3 passaggi',
    'Sono contento: il test passa',
    'Il commit 1a2b3c4 corregge la funzione',
  ])('keeps ordinary study text: %s', (text) => {
    expect(minimizePersonalData(text)).toBe(text);
  });

  it('in doubt removes a capitalized word inside a sentence: a place or a technology the list lacks goes (accepted false positive)', () => {
    expect(minimizePersonalData('Studio con Python a Roma')).toBe('Studio con Python a [nome]');
    expect(minimizePersonalData('Oggi uso Ruby con Ada')).toBe('Oggi uso [nome] con [nome]');
  });

  it('keeps a lone capitalized word that is exactly a concept title of the project or a common technology', () => {
    const conceptTitles = ['Ricorsione', 'Ricorsione di coda'];
    expect(minimizePersonalData('Oggi ripasso la Ricorsione in Python con Marta', { conceptTitles })).toBe('Oggi ripasso la Ricorsione in Python con [nome]');
    expect(minimizePersonalData('Oggi ripasso la Ricorsione con Marta')).toBe('Oggi ripasso la [nome] con [nome]');
    expect(minimizePersonalData('ripasso la Coda oggi', { conceptTitles })).toBe('ripasso la [nome] oggi');
    expect(minimizePersonalData('ripasso la RICORSIONE e la Ricorsioni', { conceptTitles })).toBe('ripasso la RICORSIONE e la [nome]');
  });

  it('still removes a concept title or a technology given as a name, in a sequence or as a known identifier', () => {
    const conceptTitles = ['Ricorsione', 'Appunti'];
    expect(minimizePersonalData('Mi chiamo Python e studio la Ricorsione', { conceptTitles })).toBe('Mi chiamo [nome] e studio la Ricorsione');
    expect(minimizePersonalData('ciao Ricorsione, ne parlo con Ricorsione Bianchi', { conceptTitles })).toBe('ciao [nome], ne parlo con [nome]');
    expect(minimizePersonalData('ti mando Appunti stasera', { conceptTitles, knownIdentifiers: ['Appunti'] })).toBe('ti mando [identificativo] stasera');
  });

  it('declares its limits: a lower-case name and a name opening a sentence without a cue are not recognized', () => {
    expect(minimizePersonalData('firmato giulia bianchi')).toBe('firmato giulia bianchi');
    expect(minimizePersonalData('Giulia mi ha aiutato')).toBe('Giulia mi ha aiutato');
  });

  it('minimizes every string of a structured answer and keeps the rest', () => {
    expect(minimizePersonalDataIn({ text: 'scrivi a a@b.it', choice: ['a'], score: 3 })).toEqual({ text: 'scrivi a [email]', choice: ['a'], score: 3 });
  });

  it('applies the same exceptions to every nested string of an answer', () => {
    expect(minimizePersonalDataIn({ answers: [{ value: 'la Ricorsione in Git, chiedi a Marta' }, { value: 'mi chiamo Ricorsione' }] }, { conceptTitles: ['Ricorsione'] }))
      .toEqual({ answers: [{ value: 'la Ricorsione in Git, chiedi a [nome]' }, { value: 'mi chiamo [nome]' }] });
  });
});

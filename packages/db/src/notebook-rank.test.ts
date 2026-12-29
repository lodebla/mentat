import { expect, it } from 'vitest';
import { matchingParagraphs, rankNotebook, searchTerms, type NotebookHit } from './notebook-rank';

function passage(text: string): NotebookHit {
  return { sourceId: 'manuale', version: 3, title: 'Macchine', start: 17, end: 17 + text.length, text };
}

it.each(['\n\n', '\r\n\r\n', '\n  \n'])('separa le occorrenze e non consegna il paragrafo intermedio (%j)', (gap) => {
  const phrase = '𝞴: verifica la pompa.\nNon avviarla.';
  const body = [phrase, 'Riga di un altro argomento', phrase].join(gap);
  const hit = passage(body);
  const results = matchingParagraphs(hit, searchTerms('pompa'));
  expect(results).toEqual([0, body.lastIndexOf(phrase)].map((offset) => ({
    ...hit, text: phrase, start: hit.start + offset, end: hit.start + offset + phrase.length,
  })));
});

it('il titolo non autorizza a restituire testo estraneo', () => {
  const query = 'Macchine';
  const result = ['Privato', 'Altro\n\nRiservato'].flatMap((text) => matchingParagraphs(passage(text), searchTerms(query)));
  expect(rankNotebook(result, query, 6)).toEqual([]);
});

it('accorpa il testo uguale nello stesso punto, senza perdere le due note o la seconda occorrenza', () => {
  const hit = passage('Collaudo pompa');
  const a = { ...hit, markId: 'a', note: 'Pompa in pressione.' };
  const b = { ...hit, markId: 'b', note: 'Pompa ferma.' };
  const second = { ...hit, start: 82, end: 82 + hit.text.length };
  const result = rankNotebook([hit, b, a, a, second, second], 'pompa', 6);
  expect(result).toHaveLength(3);
  expect(result).toEqual(expect.arrayContaining([a, b, second]));
});

it('i due tagli della nota sono confini del testo originale, anche per caratteri astrali', () => {
  const note = `a𝞴${' '.repeat(199)}Zaffiro ${'d'.repeat(441)}𝞴𝞴 coda`;
  const [result] = rankNotebook([{ ...passage('Sonda'), markId: 'a', note }], 'zaffiro', 6);
  expect(result!.note).toContain('Zaffiro');
  expect(result!.note!.length).toBeLessThanOrEqual(650);
  expect(result!.note!.isWellFormed()).toBe(true);
  expect(note).toContain(result!.note);
});

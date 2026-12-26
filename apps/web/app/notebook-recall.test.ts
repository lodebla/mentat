import { expect, it } from 'vitest';
import { noteText, recall, startRecall, teachText } from './notebook-recall';

it('separa ciò che ricordavo dalle correzioni e dal dubbio che decido di salvare', () => {
  const first = 'La consegna è gratuita.';
  const attempt = recall(startRecall(), { type: 'write', text: first });
  expect(noteText(attempt)).toBeNull();
  expect(teachText(attempt)).toBeNull();
  const compare = recall(attempt, { type: 'compare' });
  const corrected = recall(compare, { type: 'write', text: '  La consegna è inclusa solo per i soci.  ' });
  const gap = recall(recall(corrected, { type: 'gap' }), { type: 'ask', text: '  Quanto costa iscriversi? ' });
  expect(noteText(gap)).toBe('Il brano non basta. Quanto costa iscriversi?');
  expect(teachText(gap)).toBeNull();
  const back = recall(gap, { type: 'back' });
  expect(back).toMatchObject({ first, draft: corrected.draft });
  expect(noteText(back)).toBe('La consegna è inclusa solo per i soci.');
  expect(teachText(back)).toBe(corrected.draft);
  expect(noteText(recall(back, { type: 'gap' }))).toBe(noteText(gap));
});

it('dopo una rilettura senza tentativo permette solo la nota, anche dopo aver corretto il testo', () => {
  const blank = recall(startRecall(), { type: 'write', text: ' \t' });
  expect(recall(blank, { type: 'compare' }).phase).toBe('recall');
  const read = recall(blank, { type: 'read' });
  const copied = recall(read, { type: 'write', text: 'Frase riletta.' });
  expect(noteText(copied)).toBe('Frase riletta.');
  expect(teachText(copied)).toBeNull();
  expect(noteText(recall(copied, { type: 'gap' }))).toBeNull();
  expect(teachText(recall(copied, { type: 'compare' }))).toBeNull();
});

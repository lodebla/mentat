import { expect, it } from 'vitest';
import { noteText, recall, sameWords, startRecall, teachText } from './notebook-recall';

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
  expect(read.draft).toBe('');
  const copied = recall(read, { type: 'write', text: 'Frase riletta.' });
  expect(noteText(copied)).toBe('Frase riletta.');
  expect(teachText(copied)).toBeNull();
  expect(noteText(recall(copied, { type: 'gap' }))).toBeNull();
  const reread = recall(copied, { type: 'compare' });
  expect(reread).toMatchObject({ first: null });
  expect(teachText(reread)).toBeNull();
});

it('se il brano coincide restano possibili la nota e una revisione distinta dal primo testo', () => {
  const quote = 'Se P è bassa, ferma la pompa.';
  const first = '  Se P e\u0300  bassa,\nferma la pompa. ';
  expect(sameWords(first, quote)).toBe(true);
  const draft = recall(startRecall(), { type: 'write', text: first });
  expect(recall(draft, { type: 'read' })).toEqual(draft);
  const compared = recall(draft, { type: 'compare' });
  expect(noteText(compared)).toBe(first.trim());
  const erased = recall(compared, { type: 'write', text: '' });
  expect(noteText(erased)).toBeNull();
  expect(erased).toMatchObject({ first });
});

it('non confonde unità di misura, negazioni e segni nelle formule', () => {
  expect(sameWords('1 mW', '1 MW')).toBe(false);
  expect(sameWords('La pompa non parte.', 'La pompa parte.')).toBe(false);
  expect(sameWords('P = p − 2', 'P = p + 2')).toBe(false);
  expect(sameWords('ab', 'a b')).toBe(false);
});

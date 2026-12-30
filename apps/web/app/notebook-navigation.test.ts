import { expect, test } from 'vitest';
import type { NotebookLink } from '@mentat/contract';
import { citationPath, notebookAddress } from './notebook-navigation';

const a: NotebookLink = {
  sourceId: 'manuale', version: 1, start: 5, end: 8, quote: 'via', message: 'Dove?', author: 'learner',
  sessionId: 'prima', entryId: 'domanda', seq: 2, clipped: false, linkId: 'a',
};
const b = { ...a, linkId: 'b', start: 25, end: 28 };
const c = { ...b, linkId: 'c', sessionId: 'seconda', entryId: 'replica', seq: 8 };

test('una frase ripetuta e un messaggio ripetuto non identificano la coppia', () => {
  const { passage, message } = notebookAddress(citationPath(b), [a, c, b]);
  expect(passage?.start).toBe(25);
  expect(message?.entryId).toBe('domanda');
  expect(message?.sessionId).toBe('prima');
  expect(notebookAddress(citationPath(c), [b, a, c]).message?.entryId).toBe('replica');
});

test('dalla mappa e dopo il ritorno segue il brano aggiornato senza riaprire lo storico', () => {
  const moved = { ...b, version: 3, start: 35, end: 38 };
  for (const mode of ['leggi', 'attiva'] as const) {
    const path = citationPath(b, mode);
    const { passage, message, reading } = notebookAddress(path, [a, c, moved]);
    expect(passage).toMatchObject({ version: 3, start: 35, end: 38 });
    expect(message).toBeUndefined();
    expect(reading).toBe(mode === 'leggi');
    expect(notebookAddress(citationPath(passage!), [moved]).message?.entryId).toBe('domanda');
  }
});

test('una voce rimossa non si risolve per somiglianza né attraverso le vecchie coordinate', () => {
  expect(notebookAddress(citationPath(b), [a, c]).passage).toBeUndefined();
  expect(notebookAddress('manuale/1/25/28', [b]).message).toBeUndefined();
  expect(notebookAddress('r/b/altro', [b]).passage).toBeUndefined();
  expect(notebookAddress('r/b/leggi/altro', [b]).passage).toBeUndefined();
});

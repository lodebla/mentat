import { expect, test } from 'vitest';
import { weightedShards } from './shards.js';

test('bilancia per durata, con peso mediano per i nuovi file e senza recuperare file rimossi', () => {
  const timings = { a: 10, b: 7, c: 3, removed: 1 };
  const files = ['new', 'b', 'a', 'c'];
  expect(weightedShards(files, 2, timings)).toEqual([['a', 'c'], ['b', 'new']]);
});

test('copre ogni file una volta anche a parità di peso e con discovery in ordine diverso', () => {
  const files = ['d', 'b', 'a', 'c', 'e'];
  const shards = weightedShards(files, 4, {});
  expect(shards).toEqual([['a', 'e'], ['b'], ['c'], ['d']]);
  expect(weightedShards(files.reverse(), 4, {})).toEqual(shards);
});

test('rifiuta duplicati, gruppi vuoti e durate non valide', () => {
  expect(() => weightedShards(['a', 'a'], 2, {})).toThrow();
  expect(() => weightedShards(['a'], 2, {})).toThrow();
  expect(() => weightedShards(['a'], 1, { a: 0 })).toThrow();
});

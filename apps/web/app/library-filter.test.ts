import { expect, it } from 'vitest';
import type { LibraryItem, LibraryTarget } from '@mentat/contract';
import { allItems, libraryIndex } from './library-filter';

const target: LibraryTarget = { id: 'replica', revision: '2', title: 'Replica', conceptId: 'replica', statement: 'Gestire un guasto', level: 2 };
const original: LibraryItem = {
  id: 'prima', title: 'Priorità', version: 1, type: 'compare', concept: 'Repliche', target: target.statement, summary: 'Conferma sincrona',
  ownerProjectId: 'sorgente', ownerProjectTitle: 'Borea', language: 'it', level: 2, savedByMe: true, available: true, bindings: [],
  uses: 0, useful: 0, createdAt: '2026-01-01T10:00:00Z', fingerprint: 'a'.repeat(64),
};

it('combina indizi sulla stessa voce, con accenti composti o separati, senza confondere le lingue', () => {
  const locale = { ...original, id: 'locale', title: 'Priorita\u0300', language: 'it-ch' };
  const other = { ...original, id: 'altra', title: 'Ritardo', ownerProjectTitle: 'Ostro' };
  const { matching } = libraryIndex({ entries: [locale, other, original], targets: [target] }, 'sorgente');
  const query = '  BOREA    priorita   guasto  Confronto  ';
  expect(matching({ ...allItems, query })).toEqual([locale, original]);
  expect(matching({ ...allItems, query: 'PRIORITÀ', language: 'it' })).toEqual([original]);
  expect(matching({ ...allItems, query: 'ritardo Borea' })).toEqual([]);
  expect(matching({ ...allItems, query: 'borea', type: 'steps' })).toEqual([]);
  expect(matching({ ...allItems, query, level: '1' })).toEqual([]);
  expect(matching(allItems)).toEqual([locale, other, original]);
});

it('distingue i collegamenti esistenti dalla possibilità di collegare la revisione corrente', () => {
  const linked = { ...original, id: 'collegata', bindings: [{ targetId: target.id, targetRevision: target.revision }] };
  const previous = { ...original, id: 'vecchia', bindings: [{ targetId: target.id, targetRevision: '1' }] };
  const unavailable = { ...original, id: 'segnalata', available: false };
  const own = { ...original, id: 'qui', ownerProjectId: 'qui' };
  const higher = { ...original, id: 'avanzata', level: 3 as const };
  const { matching } = libraryIndex({ entries: [linked, unavailable, previous, own, higher], targets: [target] }, 'qui');
  expect(matching({ ...allItems, show: 'compatible' })).toEqual([previous]);
  expect(matching({ ...allItems, show: 'linked' })).toEqual([linked, previous]);
  expect(matching({ ...allItems, show: 'available', level: '2' })).toEqual([linked, previous, own]);
});

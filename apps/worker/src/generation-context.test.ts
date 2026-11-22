import { describe, expect, it } from 'vitest';
import { attachmentIdsIn, relevantTargets } from './generation-context';

const roadmap = {
  concepts: [
    { id: 'tables', title: 'Tabelle', prerequisiteIds: [] },
    { id: 'keys', title: 'Chiavi', prerequisiteIds: ['tables'] },
    { id: 'joins', title: 'Join', prerequisiteIds: ['keys'] },
    { id: 'windows', title: 'Funzioni finestra', prerequisiteIds: ['tables'] },
  ],
  targets: [
    { id: 't-tables', conceptId: 'tables', statement: 'Descrivere una tabella' },
    { id: 't-keys', conceptId: 'keys', statement: 'Spiegare la chiave primaria' },
    { id: 't-joins', conceptId: 'joins', statement: 'Spiegare una join tra ordini e clienti' },
    { id: 't-windows', conceptId: 'windows', statement: 'Usare una funzione finestra' },
  ],
};

describe('relevantTargets', () => {
  it('takes the target and the targets of every concept it depends on, directly or not, and no other', () => {
    const { targetIds } = relevantTargets(roadmap, 't-joins');
    expect([...targetIds].sort()).toEqual(['t-joins', 't-keys', 't-tables']);
  });

  it('names the target and its concept with distinctive words, without short or common ones', () => {
    const { terms } = relevantTargets(roadmap, 't-joins');
    expect(terms).toEqual(expect.arrayContaining(['spiegare', 'join', 'ordini', 'clienti']));
    expect(terms).not.toContain('una');
    expect(terms).not.toContain('tra');
  });

  it('falls back to the target alone when the roadmap does not know it', () => {
    expect(relevantTargets(roadmap, 'sconosciuto')).toEqual({ targetIds: ['sconosciuto'], terms: [] });
  });
});

describe('attachmentIdsIn', () => {
  const source = (attachmentId: string) => ({ sourceKind: 'attachment', attachmentId, digest: 'd', derivation: 'original' });
  const A = '11111111-1111-4111-8111-111111111111';
  const B = '22222222-2222-4222-8222-222222222222';

  it('takes the source of a file read and each source of a search, and nothing else', () => {
    expect(attachmentIdsIn({ name: 'read_file', args: { path: 'x' }, result: { content: 'testo', source: source(A) } })).toEqual([A]);
    expect(attachmentIdsIn({ name: 'search_code', args: { query: 'x' }, result: { results: [{ path: 'a', line: 'x', source: source(A) }, { path: 'b', line: 'x' }, { path: 'c', line: 'x', source: source(B) }, { path: 'd', line: 'x', source: source(A) }] } })).toEqual([A, B]);
  });

  it('does not take an id the model wrote in the arguments of a refused call, nor one an error or a listing carries', () => {
    expect(attachmentIdsIn({ name: 'read_file', args: { path: 'x', attachmentId: A }, result: { error: 'Argomenti non validi: attachmentId' } })).toEqual([]);
    expect(attachmentIdsIn({ name: 'read_file', args: { attachmentId: A, source: source(A) }, result: { error: 'Argomenti non validi' } })).toEqual([]);
    expect(attachmentIdsIn({ name: 'list_files', args: { path: A }, result: { files: [A], source: source(A) } })).toEqual([]);
    expect(attachmentIdsIn({ name: 'search_code', args: { query: A }, result: { results: [{ path: 'a', line: A }] } })).toEqual([]);
  });

  it('takes a source only when it is an attachment, and ignores any other shape', () => {
    expect(attachmentIdsIn({ name: 'read_file', args: {}, result: { content: 'c', source: { sourceKind: 'repository', attachmentId: A } } })).toEqual([]);
    expect(attachmentIdsIn({ name: 'read_file', args: {}, result: { source: { sourceKind: 'attachment', attachmentId: 7 } } })).toEqual([]);
    for (const odd of [null, 'testo', 3, [], {}, { name: 'read_file' }, { name: 'read_file', result: null }]) expect(attachmentIdsIn(odd)).toEqual([]);
  });
});
